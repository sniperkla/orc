const axios = require('axios');
const config = require('./config');
const fs = require('fs-extra');
const path = require('path');

const OCR_TIMEOUT_MS = 30000;

async function getKnownTags() {
    try {
        const samplePath = path.join(process.cwd(), 'samplebills');
        if (!fs.existsSync(samplePath)) return [];
        const files = await fs.readdir(samplePath);
        return files.map(f => path.parse(f).name.toUpperCase());
    } catch (e) { return []; }
}

async function extractBillInfo(buffer) {
    if (!config.openRouterApiKey || config.openRouterApiKey.includes('your_')) return null;

    const knownTags = await getKnownTags();
    const tagHint = knownTags.length > 0 ? `Known Categories/Layouts: ${knownTags.join(', ')}.` : "";

    try {
        const base64Image = buffer.toString('base64');
        const url = 'https://openrouter.ai/api/v1/chat/completions';
        
        const payload = {
            model: config.ocrModel,
            messages: [
                {
                    role: 'system',
                    content: `You are an expert at parsing Thai bills.
1. Shop: Identify name or "Unknown".
2. Items: Summary of items.
3. Tag: Identify the Bank or Category. ${tagHint}
   - IMPORTANT: Match by VISUAL LAYOUT. If this bill looks like the layout of a known category (same paper, same handwriting style), use that tag even if the name isn't printed.
4. Total: Grand Total.
5. Date: Transaction date (CE).

Return ONLY:
Shop: [name]
Items: [summary]
Tag: [tag]
Total Price: [number]
Date: [DD/MM/YYYY HH:mm]`
                },
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: 'Identify this bill. Pay close attention to the visual layout to match it with known categories.' },
                        {
                            type: 'image_url',
                            image_url: { url: `data:image/jpeg;base64,${base64Image}` },
                        },
                    ],
                },
            ],
        };

        const response = await axios.post(url, payload, {
            timeout: OCR_TIMEOUT_MS,
            headers: { 'Authorization': `Bearer ${config.openRouterApiKey}`, 'Content-Type': 'application/json' },
        });

        return response.data.choices[0].message.content;
    } catch (error) {
        console.error('[OCR] Error:', error.message);
        throw new Error(`AI OCR Failed: ${error.message}`);
    }
}

module.exports = { extractBillInfo };