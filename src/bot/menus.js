const { Markup } = require('telegraf');

const mainMenu = Markup.keyboard([
    ['📊 ดูตามวันที่ในใบเสร็จ', '📝 ดูตามวันที่บันทึก'],
    ['📥 ดาวน์โหลด Excel ทั้งหมด', '🔍 ค้นหาด่วน'],
    ['🧠 เทรน AI']
]).resize();

const billMenu = Markup.keyboard([
    ['📈 สรุปยอดวันนี้', '🗓️ ยอดเดือนนี้'],
    ['📅 ยอดรายปี', '🔙 กลับเมนูหลัก']
]).resize();

const recordMenu = Markup.keyboard([
    ['🆕 บันทึกวันนี้', '🗓️ บันทึกเดือนนี้'],
    ['📅 บันทึกรายปี', '🔙 กลับเมนูหลัก']
]).resize();

const cancelMenu = Markup.keyboard([
    ['🗑️ ยกเลิก']
]).resize();

const confirmKeyboard = Markup.keyboard([
    ['✅ ใช่', '❌ ไม่ใช่'],
    ['🗑️ ยกเลิก']
]).oneTime().resize();

module.exports = {
    mainMenu,
    billMenu,
    recordMenu,
    cancelMenu,
    confirmKeyboard
};
