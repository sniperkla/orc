const fs = require('fs');
const path = require('path');

const CACHE_TTL_MS = 30000;

let cachedTags = [];
let cachedAt = 0;

async function readTagsFromDisk() {
    const samplePath = path.join(process.cwd(), 'samplebills');
    if (!fs.existsSync(samplePath)) return [];

    const files = await fs.promises.readdir(samplePath);
    return [...new Set(files.map((fileName) => (
        path.parse(fileName).name.split('_')[0].toUpperCase()
    )))];
}

async function getKnownTags(options = {}) {
    const { forceRefresh = false } = options;
    const now = Date.now();

    if (!forceRefresh && cachedAt && (now - cachedAt) < CACHE_TTL_MS) {
        return cachedTags;
    }

    try {
        cachedTags = await readTagsFromDisk();
    } catch (error) {
        cachedTags = [];
    }

    cachedAt = now;
    return cachedTags;
}

function clearKnownTagsCache() {
    cachedTags = [];
    cachedAt = 0;
}

module.exports = {
    clearKnownTagsCache,
    getKnownTags
};
