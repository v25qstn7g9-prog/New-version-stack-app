// Scheduled closures for TAIFEX (not the TWSE cash market). The annual notices
// identify the final trading day before Lunar New Year; settlement-only days
// immediately following it are also excluded. Saturdays/Sundays are separate.
// Announcements/updates: https://www.taifex.com.tw/cht/11/announcement?show=m4
const CLOSED = {
  // 台期文字第1140003036號; 台期交字第1140202563號 (2/12–13);
  // 2026/07/09 and 2026/10/22 typhoon announcements.
  2026: new Set([
    "01-01", "02-12", "02-13", "02-16", "02-17", "02-18", "02-19", "02-20", "02-27",
    "04-03", "04-06", "05-01", "06-19", "07-10", "09-25", "09-28", "10-09", "10-23", "10-26", "12-25",
  ]),
  // 台期文字第1150003597號; 12/31 is the substitute holiday for 2028/01/01.
  2027: new Set([
    "01-01", "02-02", "02-03", "02-04", "02-05", "02-08", "02-09", "02-10",
    "03-01", "04-05", "04-06", "04-30", "06-09", "09-15", "09-28", "10-11", "10-25", "12-24", "12-31",
  ]),
};

// Return unknown instead of inventing sessions after the last published year.
// Add future annual notices and emergency closures when published by TAIFEX.
export function taifexDayStatus(taipeiDate) {
  const closed = CLOSED[taipeiDate.getUTCFullYear()];
  if (!closed) return "unknown";
  if (closed.has(taipeiDate.toISOString().slice(5, 10))) return "holiday";
  return [0, 6].includes(taipeiDate.getUTCDay()) ? "weekend" : "business";
}
