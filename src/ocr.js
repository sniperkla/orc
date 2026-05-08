const axios = require('axios');
const config = require('./config');

const OCR_TIMEOUT_MS = 30000; // 30 seconds max

/**
 * Extracts detailed bill information (Shop, Items, Total, Date) from an image.
 */
async function extractBillInfo(buffer) {
    if (!config.openRouterApiKey || config.openRouterApiKey.includes('your_')) {
        console.warn('[OCR] OpenRouter API Key missing. OCR skipped.');
        return null;
    }

    try {
        const base64Image = buffer.toString('base64');
        const url = 'https://openrouter.ai/api/v1/chat/completions';
        
        const payload = {
            model: config.ocrModel,
            messages: [
                {
                    role: 'system',
                    content: `You are a specialist in parsing Thai financial documents.
Extract the following:
1. Shop Name: The name of the store or restaurant.
2. Items: A brief summary of items bought (e.g., "Food and Drinks", or a short list).
3. Grand Total: The final amount paid.
4. Date: Transaction date (convert BE to CE).

RULES:
- For handwritten bills, look at the bottom right for the total.
- If not a bill, respond ONLY with "INVALID".

Return ONLY this format:
Shop: [name]
Items: [summary]
Total Price: [number]
Date: [DD/MM/YYYY HH:mm]

If not a bill: INVALID`
                },
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: 'Parse this bill. Include the shop name and a summary of items.' },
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
            headers: {
                'Authorization': `Bearer ${config.openRouterApiKey}`,
                'HTTP-Referer': 'https://eaqdragon.com',
                'X-Title': 'Bill Bot',
                'Content-Type': 'application/json',
            },
        });

        if (response.data.choices && response.data.choices.length > 0) {
            return response.data.choices[0].message.content;
        }
        return null;
    } catch (error) {
        console.error('[OCR] Error:', error.message);
        throw new Error(`AI OCR Failed: ${error.message}`);
    }
}

module.exports = { extractBillInfo };