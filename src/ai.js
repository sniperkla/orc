const axios = require('axios');
const config = require('./config');

const AI_TIMEOUT_MS = 10000;

/**
 * Parses a natural language Thai/English message and extracts intent + date info using Groq.
 */
async function parseUserIntent(userMessage) {
    if (!config.groqApiKey) return null;

    // Calculate dates in Bangkok Time (UTC+7)
    const now = new Date();
    const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
    const bkkNow = new Date(utc + (3600000 * 7));
    
    const todayStr = bkkNow.toISOString().split('T')[0];
    const yesterday = new Date(bkkNow);
    yesterday.setDate(bkkNow.getDate() - 1);
    const yesterdayStr = yesterday.toISOString().split('T')[0];

    try {
        const response = await axios.post(
            'https://api.groq.com/openai/v1/chat/completions',
            {
                model: 'llama-3.3-70b-versatile',
                messages: [
                    {
                        role: 'system',
                        content: `You are an intent parser for a Thai bill tracking bot. 
Context:
- Today is ${todayStr}
- Yesterday was ${yesterdayStr}

Intents:
- "report_today": Current day only.
- "report_month": Current month.
- "report_year": Current year.
- "report_specific": For specific dates like "เมื่อวาน" (use ${yesterdayStr}), "วันที่ 5", or "อาทิตย์ที่แล้ว".
- "report_relative": For things like "1 ชม ล่าสุด" (set hours: 1).

Filter Types:
- "timestamp" -> Based on bill date (ยอดของวันที่...).
- "createdAt" -> Based on recording date (ที่บันทึกเมื่อวาน, รายการที่เพิ่งส่ง...).

Respond ONLY with JSON:
{
  "intent": "string",
  "date": "YYYY-MM-DD or null",
  "hours": number or null,
  "filter_type": "timestamp|createdAt",
  "summary": "Thai summary"
}`
                    },
                    {
                        role: 'user',
                        content: userMessage
                    }
                ],
                temperature: 0.1,
                response_format: { type: "json_object" }
            },
            {
                timeout: AI_TIMEOUT_MS,
                headers: {
                    'Authorization': `Bearer ${config.groqApiKey}`,
                    'Content-Type': 'application/json',
                },
            }
        );

        return response.data.choices[0].message.content 
            ? JSON.parse(response.data.choices[0].message.content) 
            : null;
    } catch (err) {
        console.error('[Groq Intent] Error:', err.message);
        return null;
    }
}

module.exports = { parseUserIntent };
