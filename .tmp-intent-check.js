const mongoose = require('mongoose');
const config = require('./src/config');
const { parseUserIntent } = require('./src/ai');

(async () => {
  await mongoose.connect(config.mongoUri);

  const samples = [
    'ดูบิลวันที่ 11/05/2026',
    'ขอดูบิลวันที่ในใบเสร็จ 11/05/2026',
    'ดูบิลที่บันทึกวันที่ 11/05/2026',
    'ยอดวันที่ 11/05/2026',
    'ดูรายการวันที่ 11/05/2026'
  ];

  for (const sample of samples) {
    const intent = await parseUserIntent(sample, { botName: 'Bot-1' });
    console.log('QUERY:', sample);
    console.log(JSON.stringify(intent, null, 2));
    console.log('---');
  }

  await mongoose.connection.close();
})().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
