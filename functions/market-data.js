/**
 * functions/market-data.js — 大盤資料的共用純函式（市場狀態、資料狀態、MIS／MI_5MINS 解析、量比、
 * 類股、權值股貢獻點數、台指期與基差）。
 *
 * 每個資料區塊都帶 source / asOf（來源時間）/ fetchedAt / status：
 *   ok       正常
 *   stale    盤中超過 STALE_AFTER_MS 沒更新，或這次抓取失敗（保留上一次的值並附 error）
 *   partial  比較基礎不足（例如前 5 日只拿到 3 天，或上櫃沒有每 5 秒統計）
 *   suspect  來源給的值不合理（例如累計量變少），沒有採用
 *   closed   不在盤中；收盤後沒更新是正常的，不算 stale
 */

import { parseTwseItem } from "./quote.js";

// 盤中排程每分鐘跑一次；連續漏兩次才算 stale。
export const STALE_AFTER_MS = 3 * 60 * 1000;

const PRE_OPEN = 8 * 60 + 30;
const OPEN = 9 * 60;
const CLOSE = 13 * 60 + 30;
const FIXED_FROM = 14 * 60;
const FIXED_TO = 14 * 60 + 30;
// 台指期一般交易時段 08:45–13:45，跟股票的 09:00–13:30 不同；到期合約最後交易日 13:30 收盤。
const FUTURES_OPEN = 8 * 60 + 45;
const FUTURES_CLOSE = 13 * 60 + 45;
const FUTURES_LAST_DAY_CLOSE = 13 * 60 + 30;

const pad = (n) => String(n).padStart(2, "0");

export function taipeiParts(now) {
  const t = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  return {
    day: `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`,
    year: t.getUTCFullYear(),
    month: t.getUTCMonth() + 1,
    date: t.getUTCDate(),
    weekday: t.getUTCDay(),
    minuteOfDay: t.getUTCHours() * 60 + t.getUTCMinutes(),
    label: `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`,
  };
}

export function labelToMinute(label) {
  const m = /^(\d{2}):(\d{2})$/.exec(label || "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
}

export function minuteToLabel(minute) {
  return `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
}

// 台指期月結算：每月第三個週三（遇休市順延，這裡只標日期本身）。
export function settlementDateOf(year, month) {
  const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const firstWed = 1 + ((3 - firstWeekday + 7) % 7);
  return `${year}-${pad(month)}-${pad(firstWed + 14)}`;
}

/**
 * 台指期日盤的時段名稱：合約最後交易日是 "futures_last_day"（13:30 收），其他日子 "futures"（13:45 收）。
 * 名目結算日遇休市會順延，合約在名目結算日之後還有行情就是順延後的最後交易日。
 * 不知道合約時用當天的近月：當天就是本月名目結算日才算最後交易日。
 */
export function futuresSession(day, contractMonth = null) {
  const [y, m] = (contractMonth || day.slice(0, 7)).split("-").map(Number);
  const settlement = settlementDateOf(y, m);
  return (contractMonth ? day >= settlement : day === settlement) ? "futures_last_day" : "futures";
}

export const futuresCloseLabel = (session) => minuteToLabel(session === "futures_last_day" ? FUTURES_LAST_DAY_CLOSE : FUTURES_CLOSE);

// 行事曆抓不到（closed 為 null）時平日回 unknown：分不出休市還是開盤，不猜。
export function marketState(now, holiday = { closed: null, reason: null }) {
  const p = taipeiParts(now);
  const settlementDate = settlementDateOf(p.year, p.month);
  const base = {
    today: p.day,
    asOf: now.toISOString(),
    halfDay: false,
    settlementDate,
  };
  if (p.weekday === 0 || p.weekday === 6) {
    return { ...base, session: "holiday", marketDay: false, holiday: p.weekday === 6 ? "週六休市" : "週日休市", settlementDay: false };
  }
  if (holiday?.closed === true) {
    return { ...base, session: "holiday", marketDay: false, holiday: holiday.reason || "休市日", settlementDay: false };
  }
  if (holiday?.closed !== false) {
    return { ...base, session: "unknown", marketDay: null, holiday: null, settlementDay: p.day === settlementDate ? null : false };
  }
  const m = p.minuteOfDay;
  let session = "closed";
  if (m >= PRE_OPEN && m < OPEN) session = "pre_open";
  else if (m >= OPEN && m < CLOSE) session = "open";
  else if (m >= FIXED_FROM && m < FIXED_TO) session = "after_hours_fixed";
  return { ...base, session, marketDay: true, holiday: null, settlementDay: p.day === settlementDate };
}

/**
 * 這個時段是不是「該有資料在跑」。行事曆不明（unknown）時看時鐘：落在時段內就當可能在跑，
 * 讓 freshness 用時間判 ok／stale，不擅自宣告收盤。
 * session = "futures"／"futures_last_day" 是台指期日盤 08:45–13:45（最後交易日到 13:30）：
 * 開市日（或行事曆不明）只看時鐘，不看股票的 session。
 */
export function isLiveSession(state, now, session = "open") {
  if (session === "futures" || session === "futures_last_day") {
    if (state?.marketDay === false || (state?.session !== "unknown" && state?.marketDay !== true)) return false;
    const m = taipeiParts(now).minuteOfDay;
    return m >= FUTURES_OPEN && m < (session === "futures_last_day" ? FUTURES_LAST_DAY_CLOSE : FUTURES_CLOSE);
  }
  if (state?.session === session) return true;
  if (state?.session !== "unknown") return false;
  const m = taipeiParts(now).minuteOfDay;
  return session === "pre_open" ? m >= PRE_OPEN && m < OPEN : m >= OPEN && m < CLOSE;
}

export function freshness(block, state, now, { session = "open", staleAfterMs = STALE_AFTER_MS } = {}) {
  if (!block) return null;
  if (!isLiveSession(state, now, session)) return "closed";
  if (block.status === "suspect") return "suspect";
  const asOf = Date.parse(block.asOf || "");
  if (!Number.isFinite(asOf) || now.getTime() - asOf > staleAfterMs) return "stale";
  if (block.error) return "stale";
  return block.status === "partial" ? "partial" : "ok";
}

export const missingFields = (obj) => Object.keys(obj).filter((k) => !Number.isFinite(obj[k]));

const num = (v) => {
  if (v == null) return null;
  const s = String(v).replace(/,/g, "").trim();
  if (!s || s === "-" || s === "--") return null;
  const x = Number(s);
  return Number.isFinite(x) ? x : null;
};
const round2 = (x) => (x == null ? null : Math.round(x * 100) / 100);

export const priceChange = (price, prevClose) => ({
  change: prevClose != null ? round2(price - prevClose) : null,
  changePct: prevClose ? round2(((price - prevClose) / prevClose) * 100) : null,
});

// ── MIS（mis.twse.com.tw getStockInfo）──────────────────────

export const MIS_CHANNELS = { twse: "tse_t00.tw", tpex: "otc_o00.tw" };
const MIS_CODES = { twse: "t00", tpex: "o00" };

function misDay(row) {
  const d = String(row?.d || "");
  return /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : null;
}

function parseMisIndexRow(row, today) {
  const day = misDay(row);
  if (day !== today) return { error: "mis_not_today", sourceDay: day };
  const tlong = Number(row.tlong);
  const price = num(row.z);
  const prevClose = num(row.y);
  const missing = missingFields({ tlong: Number.isFinite(tlong) && tlong > 0 ? tlong : null, price });
  if (missing.length) return { error: `mis_missing_fields:${missing.join(",")}`, missing };
  return {
    asOf: new Date(tlong).toISOString(),
    time: /^\d{2}:\d{2}/.test(row.t || "") ? row.t.slice(0, 5) : taipeiParts(new Date(tlong)).label,
    price,
    prevClose,
    ...priceChange(price, prevClose),
    open: num(row.o),
    high: num(row.h),
    low: num(row.l),
  };
}

// MIS 的 m 是累計成交量（張）、r 是累計成交筆數；盤中沒有累計成交金額。
export function parseMisIndices(json, today) {
  const rows = Array.isArray(json?.msgArray) ? json.msgArray : [];
  const out = {};
  for (const [market, code] of Object.entries(MIS_CODES)) {
    const row = rows.find((r) => r?.c === code);
    if (!row) { out[market] = { error: "mis_missing_row" }; continue; }
    const fields = parseMisIndexRow(row, today);
    const lots = num(row.m);
    const trades = num(row.r);
    if (fields.error) { out[market] = fields; continue; }
    // 價格、累計張數、累計筆數少一項，這一分鐘就不能進序列：整筆不採用，由 mergeMarketMinute 保留舊值。
    const missing = missingFields({ lots, trades });
    if (missing.length) { out[market] = { error: `mis_missing_fields:${missing.join(",")}`, missing }; continue; }
    out[market] = { ...fields, lots, trades };
  }
  return out;
}

/**
 * 把這一分鐘的 MIS 結果併進上一次的市場區塊。失敗時保留舊值、標 stale 並附 error；
 * 累計量比上一筆少（來源錯亂）時不採用、標 suspect。
 */
export function mergeMarketMinute(prev, parsed, fetchedAt, source = "twse-mis") {
  const fetchedIso = fetchedAt.toISOString();
  const keep = prev && typeof prev === "object" ? prev : { turnover: [] };
  const turnover = Array.isArray(keep.turnover) ? keep.turnover : [];
  if (!parsed || parsed.error) {
    const missing = parsed?.missing?.length ? { missing: [...new Set([...(keep.missing || []), ...parsed.missing])] } : {};
    return { ...keep, source, fetchedAt: fetchedIso, status: "stale", error: parsed?.error || "fetch_failed", ...missing, turnover };
  }
  const last = turnover[turnover.length - 1];
  // 邊緣快取偶爾回較舊的一分鐘：不能讓舊價格蓋掉新的，也不能讓量序列跟 asOf 對不起來。
  const keptAsOf = Date.parse(keep.asOf || "");
  if ((Number.isFinite(keptAsOf) && Date.parse(parsed.asOf) < keptAsOf) || (last && labelToMinute(parsed.time) < labelToMinute(last[0]))) {
    return { ...keep, source, fetchedAt: fetchedIso, status: "stale", error: "source_time_regressed", turnover };
  }
  if (last && parsed.lots < last[1]) {
    return { ...keep, source, fetchedAt: fetchedIso, status: "suspect", error: "cumulative_volume_decreased", turnover };
  }
  const point = [parsed.time, parsed.lots, parsed.trades];
  const next = turnover.filter((r) => r[0] !== parsed.time);
  next.push(point);
  next.sort((a, b) => labelToMinute(a[0]) - labelToMinute(b[0]));
  const { time, lots, trades, ...fields } = parsed;
  // 昨收／開高低偶爾缺：沿用上一筆的值，標 partial 並列出缺哪些。
  const missing = keepMissing(fields, keep, OPTIONAL_INDEX_FIELDS, "prevClose");
  if (!missing.length) return { source, asOf: parsed.asOf, fetchedAt: fetchedIso, status: "ok", ...fields, turnover: next };
  return { source, asOf: parsed.asOf, fetchedAt: fetchedIso, status: "partial", ...fields, missing, turnover: next };
}

const OPTIONAL_INDEX_FIELDS = ["prevClose", "open", "high", "low"];

// 昨收／昨結算沿用上一筆時漲跌要重算，否則會是 null 配舊價。
function keepMissing(fields, keep, keys, base) {
  const missing = keys.filter((k) => fields[k] == null);
  for (const k of missing) if (keep?.[k] != null) fields[k] = keep[k];
  if (missing.includes(base) && fields[base] != null) {
    Object.assign(fields, priceChange(fields.price, fields[base]));
  }
  return missing;
}

// 只缺開高低的 partial 也能用：權值股與基差只需要昨收與這一分鐘的價格。
const indexUsable = (twse) => (twse?.status === "ok" || twse?.status === "partial") && !twse.error;

/**
 * 盤前 08:30–08:59 的 MIS。只有「今天的資料、來源時間在 08:30–09:00、z 有值」才當試撮值；
 * 只有昨收或還是前一交易日的資料就標 partial 並寫明原因，不拿昨收冒充試撮。
 */
export function parsePreOpenMis(json, today) {
  const rows = Array.isArray(json?.msgArray) ? json.msgArray : [];
  const out = {};
  for (const [market, code] of Object.entries(MIS_CODES)) {
    const row = rows.find((r) => r?.c === code);
    if (!row) { out[market] = { error: "mis_missing_row" }; continue; }
    const d = String(row.d || "");
    const day = /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : null;
    const tlong = Number(row.tlong);
    const asOf = Number.isFinite(tlong) && tlong > 0 ? new Date(tlong).toISOString() : null;
    if (day !== today) { out[market] = { asOf, status: "partial", reason: "mis_not_today", sourceDay: day, price: null, prevClose: null }; continue; }
    const minute = asOf ? taipeiParts(new Date(tlong)).minuteOfDay : NaN;
    const price = num(row.z);
    const prevClose = num(row.y);
    if (price == null || !(minute >= PRE_OPEN && minute < OPEN)) {
      out[market] = { asOf, status: "partial", reason: price == null ? "no_trial_price" : "not_pre_open_time", price: null, prevClose };
      continue;
    }
    // 沒有昨收就算不出漲跌：價格照收，標 partial，昨收由 mergePreOpenMarket 沿用上一筆。
    out[market] = {
      asOf,
      status: prevClose == null ? "partial" : "ok",
      ...(prevClose == null ? { missing: ["prevClose"] } : {}),
      price,
      prevClose,
      ...priceChange(price, prevClose),
    };
  }
  return out;
}

// ── 證交所 MI_5MINS（每 5 秒委託成交統計）──────────────────────

const MI5_FIELDS = { trades: "累積成交筆數", lots: "累積成交數量", value: "累積成交金額" };
const MI5_DEFAULT_INDEX = { trades: 5, lots: 6, value: 7 };

// 一份全日報表約 3,240 列，每列都跑 regex 會吃掉幾 ms CPU；"HH:MM:SS"／"HHMMSS" 直接讀字元碼。
const digit = (s, i) => s.charCodeAt(i) - 48;

function secondOf5Sec(raw) {
  let s = typeof raw === "string" ? raw : String(raw ?? "");
  if (s.length !== 8 && s.length !== 6) s = s.replace(/\D/g, "");
  const step = s.length === 8 ? 3 : s.length === 6 ? 2 : 0;
  if (!step) return -1;
  const h = digit(s, 0) * 10 + digit(s, 1);
  const m = digit(s, step) * 10 + digit(s, step + 1);
  const sec = digit(s, step * 2) * 10 + digit(s, step * 2 + 1);
  if (!(h >= 0 && h < 24 && m >= 0 && m < 60 && sec >= 0 && sec < 60)) return -1;
  return h * 3600 + m * 60 + sec;
}

const secondLabel = (t) => `${minuteToLabel(Math.floor(t / 60))}:${pad(t % 60)}`;
const CLOSE_SOURCE_TIME = secondLabel(CLOSE * 60);

/**
 * 5 秒列 → 每分鐘一列 [HH:MM, 累計張數, 累計筆數, 累計金額(百萬元), 來源時間 HH:MM:SS]。
 * HH:MM 表示「累計到 HH:MM:00 為止」：取 (HH:MM-1:00, HH:MM:00] 這一分鐘的最後一列，
 * 跟盤中 MIS 在 HH:MM 剛過時取的累計量對齊。13:29:55 也歸在 13:30，所以收盤是否完整要看來源時間。
 * 開盤 09:00:00 那列還沒有成交，會略過。
 */
export function minuteRowsFrom5Sec(rows, timeOf = (r) => r?.time, valuesOf = (r) => r) {
  const byMinute = new Map();
  for (let i = rows.length - 1; i >= 0; i--) {
    const t = secondOf5Sec(timeOf(rows[i]));
    if (t < 0) continue;
    const minute = Math.ceil(t / 60);
    if (byMinute.has(minute)) continue;
    const r = valuesOf(rows[i]);
    if (r.lots == null || r.trades == null) continue;
    byMinute.set(minute, [minuteToLabel(minute), r.lots, r.trades, r.value, secondLabel(t)]);
  }
  return [...byMinute.entries()].sort((a, b) => a[0] - b[0]).map(([, row]) => row);
}

/**
 * MI_5MINS 日報完整性：最後一筆有效列的來源時間要到 13:30:00（收盤集合競價那列），
 * 且張數、筆數、金額都有，才算完整交易日。沒有來源時間的舊格式一律當作沒有收盤列。
 * 回傳缺的項目（close_row／cumLots／cumTrades／cumValueMillion），空陣列表示完整。
 */
export function mi5Missing(minutes) {
  const last = minutes?.[minutes.length - 1];
  if (!last) return ["minutes"];
  const closed = typeof last[4] === "string" && last[4] >= CLOSE_SOURCE_TIME;
  const missing = closed ? [] : ["close_row"];
  return missing.concat(missingFields({ cumLots: last[1], cumTrades: last[2], cumValueMillion: last[3] }));
}

// rwd 版可指定日期；stat「沒有符合條件」是那天沒資料（休市或還沒公布），不是抓取失敗。
export function parseMi5Rwd(json) {
  if (!json || typeof json !== "object") return { error: "mi5_not_json" };
  if (json.stat !== "OK") return /沒有符合條件/.test(String(json.stat || "")) ? { noData: true } : { error: `mi5_stat:${String(json.stat || "").slice(0, 40)}` };
  const fields = Array.isArray(json.fields) ? json.fields : [];
  const idx = {};
  for (const [k, name] of Object.entries(MI5_FIELDS)) {
    const i = fields.indexOf(name);
    idx[k] = i >= 0 ? i : MI5_DEFAULT_INDEX[k];
  }
  const data = Array.isArray(json.data) ? json.data : [];
  const minutes = minuteRowsFrom5Sec(data, (r) => r?.[0], (r) => ({ trades: num(r[idx.trades]), lots: num(r[idx.lots]), value: num(r[idx.value]) }));
  return minutes.length ? { minutes } : { noData: true };
}

/** OpenAPI 版（只有最近一個完整交易日、沒有日期欄位）。 */
export function parseMi5OpenApi(json) {
  if (!Array.isArray(json)) return { error: "mi5_openapi_not_array" };
  const minutes = minuteRowsFrom5Sec(json, (r) => r?.Time, (r) => ({ trades: num(r.AccTransaction), lots: num(r.AccTradeVolume), value: num(r.AccTradeValue) }));
  return minutes.length ? { minutes } : { noData: true };
}

export function minuteLookup(minutes) {
  const rows = minutes || [];
  const keys = rows.map((r) => labelToMinute(r[0]));
  return (target) => {
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (keys[mid] <= target) lo = mid + 1;
      else hi = mid;
    }
    return lo ? rows[lo - 1] : null;
  };
}

export const rowAt = (minutes, label) => minuteLookup(minutes)(labelToMinute(label));

/**
 * 量比 = 今日累計張數 ÷ 前 N 日同時間平均；全日預估 = 今日累計 × 平均(前 N 日全日 ÷ 同時間)。
 */
export function turnoverComparison(cumLots, label, days) {
  const usable = [];
  for (const d of days || []) {
    const same = rowAt(d.minutes, label);
    const full = d.minutes?.[d.minutes.length - 1];
    if (!same || !full || !(same[1] > 0)) continue;
    usable.push({ day: d.day, cumLots: same[1], cumValueMillion: same[3] ?? null, fullLots: full[1] });
  }
  const prev5 = usable.map(({ day, cumLots: lots, cumValueMillion }) => ({ day, cumLots: lots, cumValueMillion }));
  if (!usable.length || cumLots == null) return { prev5, volumeRatio: null, projectedLots: null, comparisonDays: usable.length };
  const avgSame = usable.reduce((s, d) => s + d.cumLots, 0) / usable.length;
  const avgShape = usable.reduce((s, d) => s + d.fullLots / d.cumLots, 0) / usable.length;
  return {
    prev5,
    volumeRatio: round2(cumLots / avgSame),
    projectedLots: Math.round(cumLots * avgShape),
    comparisonDays: usable.length,
  };
}

/**
 * 類股、權值股、台指期的當日失敗清單：[{ source: "mis" | "closeFill" | "kv", error, at }]，每個 source 只留最後一筆。
 * 成功不清掉：清單回答「今天哪些來源失敗過、最後一次是什麼時候」，現在新不新鮮由 status 回答。
 * 清單跟著 intraday:<day>／market-daily:<day> 存，key 本身就是一天一份，不必另外按日期清。
 */
export function noteError(errors, source, error, at) {
  return [...(errors || []).filter((e) => e.source !== source), { source, error, at }];
}

// ── 類股指數（MIS tse_t01–t33；收盤用證交所 MI_INDEX）──────────────

// t19、t32、t33 目前 MIS 回空白列，留著是因為代碼不存在時 MIS 只會略過，不必維護名單。
export const SECTOR_CODES = Array.from({ length: 33 }, (_, i) => `t${String(i + 1).padStart(2, "0")}`);

/*
 * 類股狀態表：codes: { t13: { name, value, error } }。error 是該檔「現在的值是不是舊的」，
 * 只有該代碼再解析成功才清掉；整塊的失敗歷史另記在 errors（noteError）。
 * 完整性只用代碼判斷，名稱只拿來對官方收盤報表（MI_INDEX 以名稱為 key）。
 */

/**
 * MIS 回應 → { rows: { 代碼: { name, value } | { name, error } }, error? }。
 * 一列都沒解析成功（沒有類股列、全部不是今天、全部缺價）時另帶整批 error，但逐列結果照樣回，
 * 合併時逐檔錯誤與名稱才不會因為整批失敗被丟掉。
 */
export function parseMisSectors(json, today) {
  const msg = Array.isArray(json?.msgArray) ? json.msgArray : [];
  const rows = {};
  let ok = 0;
  let notToday = null;
  for (const row of msg) {
    if (!SECTOR_CODES.includes(row?.c)) continue;
    const name = row.n ? String(row.n) : null;
    const fields = parseMisIndexRow(row, today);
    if (fields.error) {
      rows[row.c] = { name, error: fields.error };
      if (fields.error === "mis_not_today") notToday = fields.sourceDay;
      continue;
    }
    const { time, ...value } = fields;
    rows[row.c] = { name, value };
    ok++;
  }
  if (ok) return { rows };
  return notToday ? { rows, error: "mis_not_today", sourceDay: notToday } : { rows, error: "mis_missing_row" };
}

const sectorEntries = (block) => Object.entries(block?.codes || {});

/**
 * 整批失敗不動狀態表：每一檔的值都還是上一次成功的，標整塊 stale 就夠。
 * 這一分鐘漏列、解析失敗或來源時間倒退的那一檔保留上一次的成功值，錯誤跟著該檔，不能讓一檔拖垮整塊。
 */
export function mergeSectors(prev, parsed, fetchedAt, source = "twse-mis") {
  const codes = Object.fromEntries(sectorEntries(prev).map(([code, e]) => [code, { ...e }]));
  const fetchedIso = fetchedAt.toISOString();
  const meta = (status, error) => {
    const asOf = Object.values(codes).reduce((max, e) => (e.value?.asOf > max ? e.value.asOf : max), "");
    const errors = error ? noteError(prev?.errors, "mis", error, fetchedIso) : prev?.errors || [];
    return { source, asOf, fetchedAt: fetchedIso, status, errors, codes };
  };
  if (!parsed?.rows) return meta("stale", parsed?.error || "fetch_failed");
  for (const [code, e] of Object.entries(codes)) if (!parsed.rows[code]) e.error = "mis_missing_row";
  for (const [code, row] of Object.entries(parsed.rows)) {
    const e = (codes[code] ||= { name: null, value: null, error: null });
    if (row.name) e.name = row.name;
    if (row.error) { e.error = row.error; continue; }
    if (e.value?.asOf && row.value.asOf < e.value.asOf) { e.error = "source_time_regressed"; continue; }
    const next = { ...row.value };
    const missing = keepMissing(next, e.value, OPTIONAL_INDEX_FIELDS, "prevClose");
    e.value = missing.length ? { ...next, status: "partial", missing } : next;
    e.error = null;
  }
  if (parsed.error) return meta("stale", parsed.error);
  return meta(Object.values(codes).some((e) => e.error) ? "partial" : "ok");
}

// 還沒恢復的錯誤跟著該檔帶出：值是上一次成功的。
export function sectorItems(block) {
  return sectorEntries(block)
    .filter(([, e]) => e.value)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, e]) => ({ code, name: e.name || code, ...e.value, ...(e.error ? { error: e.error } : {}) }));
}

/** 從沒成功過的類股與它的錯誤：沒有值可顯示，但不能無聲消失。 */
export function sectorErrors(block) {
  const out = {};
  for (const [code, e] of sectorEntries(block)) if (!e.value && e.error) out[code] = e.error;
  return Object.keys(out).length ? out : null;
}

export const hasSectorValue = (block) => sectorEntries(block).some(([, e]) => e.value);

/** 今天 MIS 出現過的代碼與名稱；收盤時存進 market-daily.sectorNames，下一個交易日用來補代碼清單與名稱。 */
export function sectorNameMap(block) {
  return Object.fromEntries(sectorEntries(block).map(([code, e]) => [code, e.name || null]));
}

/**
 * prevNames 是前一交易日存下的 { 代碼: 名稱 }。名稱只來自 MIS 對同一代碼給過的值，
 * 不從官方報表反推：反推要靠「剩下哪幾列」去猜，猜錯會把真的缺列藏起來。
 */
export function sectorRoster(block, prevNames = {}) {
  const names = { ...prevNames };
  for (const [code, e] of sectorEntries(block)) names[code] = e.name || names[code] || null;
  return Object.keys(names).sort().map((code) => ({ code, name: names[code] || null }));
}

/**
 * 對不到代碼的官方列不拿來抵名冊的缺：不知道是哪一檔，寧可多報缺。
 * 報表自己缺漲跌的列也算缺（以名稱列出），即使它對不到名冊。
 */
export function sectorGaps(items, roster) {
  const complete = (row) => Boolean(row) && row.change != null && row.changePct != null;
  const codes = roster.filter(({ name }) => !complete(name ? items[name] : null)).map(({ code }) => code);
  const listed = new Set(roster.map(({ name }) => name).filter(Boolean));
  const rows = Object.entries(items).filter(([name, row]) => !listed.has(name) && !complete(row)).map(([name]) => name);
  return [...codes, ...rows];
}

const stripTags = (v) => String(v ?? "").replace(/<[^>]*>/g, "").trim();

/**
 * 證交所 MI_INDEX（type=IND）→ { day, items: { 類股名稱: { close, change, changePct } } }。
 * 漲跌點數不帶正負號，方向在「漲跌(+/-)」欄的 HTML 裡。
 */
export function parseMiIndexSectors(json, day) {
  if (!json || typeof json !== "object") return { error: "mi_index_not_json" };
  if (json.stat !== "OK") return /沒有符合條件/.test(String(json.stat || "")) ? { noData: true } : { error: `mi_index_stat:${String(json.stat || "").slice(0, 40)}` };
  if (json.date && json.date !== day.replace(/-/g, "")) return { error: `mi_index_date:${json.date}` };
  const items = {};
  for (const table of Array.isArray(json.tables) ? json.tables : []) {
    if (!/價格指數/.test(String(table?.title || ""))) continue;
    const f = Array.isArray(table.fields) ? table.fields : [];
    const col = (re, fallback) => { const i = f.findIndex((x) => re.test(x)); return i >= 0 ? i : fallback; };
    const iName = col(/^指數$/, 0), iClose = col(/收盤指數/, 1), iSign = col(/漲跌\(\+\/-\)/, 2), iPts = col(/漲跌點數/, 3), iPct = col(/漲跌百分比/, 4);
    for (const r of Array.isArray(table.data) ? table.data : []) {
      const name = stripTags(r[iName]);
      const close = num(r[iClose]);
      if (!/類指數$/.test(name) || close == null) continue;
      const sign = stripTags(r[iSign]) === "-" ? -1 : 1;
      const pts = num(r[iPts]);
      const pct = num(r[iPct]);
      items[name] = { close, change: pts == null ? null : sign * Math.abs(pts), changePct: pct == null ? null : sign * Math.abs(pct) };
    }
  }
  return Object.keys(items).length ? { day, items } : { noData: true };
}

// ── 權值股貢獻點數（估算）──────────────────────────────────

export const WEIGHT_POOL_SIZE = 30;
export const WEIGHT_TOP = 10;
const TSMC = "2330";

const rocDay = (s) => {
  const m = /^(\d{3})(\d{2})(\d{2})$/.exec(String(s || ""));
  return m ? `${Number(m[1]) + 1911}-${m[2]}-${m[3]}` : null;
};

/**
 * 前一交易日市值權重：已發行普通股數 × 收盤價 ÷ 上市普通股總市值。
 * sharesText 是 t187ap03_L 原文（約 1.3MB），只用 regex 取兩個欄位，不整份 JSON.parse，省 Worker CPU。
 * 存託憑證（91 開頭）的股數是原股數、價格是 TDR 價，不能相乘，也不在加權指數裡。
 */
export function computeWeights(sharesText, dayAll) {
  if (!Array.isArray(dayAll)) return { error: "stock_day_all_not_array" };
  const shares = new Map();
  for (const m of String(sharesText || "").matchAll(/"公司代號":"([^"]*)"[^}]*?"已發行普通股數或TDR原股發行股數":"([^"]*)"/g)) {
    const n = num(m[2]);
    if (n > 0 && !/^91/.test(m[1])) shares.set(m[1].trim(), n);
  }
  if (!shares.size) return { error: "shares_missing" };
  let basisDay = null;
  let total = 0;
  const caps = [];
  for (const r of dayAll) {
    const s = shares.get(r?.Code);
    const close = num(r?.ClosingPrice);
    if (!s || !(close > 0)) continue;
    basisDay ||= rocDay(r.Date);
    const cap = s * close;
    total += cap;
    caps.push({ code: r.Code, name: String(r.Name || r.Code).trim(), cap, close });
  }
  if (!caps.length || !basisDay) return { error: "market_cap_empty" };
  caps.sort((a, b) => b.cap - a.cap);
  return {
    basisDay,
    stocks: caps.length,
    totalMarketCapMillion: Math.round(total / 1e6),
    pool: caps.slice(0, WEIGHT_POOL_SIZE).map(({ code, name, cap, close }) => ({ code, name, weight: Math.round((cap / total) * 1e6) / 1e6, close })),
  };
}

/** MIS 個股列 → { code: { price, prevClose, asOf } }；價格規則沿用 quote.js（z，沒有就 trade.z／pz）。 */
export function parseMisStocks(json, today, codes) {
  const rows = Array.isArray(json?.msgArray) ? json.msgArray : [];
  const out = {};
  for (const row of rows) {
    if (!codes.includes(row?.c) || misDay(row) !== today) continue;
    const q = parseTwseItem(row);
    if (!q) continue;
    out[row.c] = { price: q.price, prevClose: q.prevClose, asOf: q.asOfDate };
  }
  return out;
}

/**
 * 貢獻點數 ≈ 加權指數昨收 × 權重 × 個股漲跌幅（估算，非證交所公布）。
 * 大盤這一分鐘沒有新值、或落後個股超過 STALE_AFTER_MS 時不重算，保留上一次的估算：舊指數漲跌配新個股價會算錯。
 */
export function mergeWeights(prev, parsed, twse, fetchedAt, source = "twse-mis") {
  const fetchedIso = fetchedAt.toISOString();
  const keep = prev && typeof prev === "object" ? prev : { method: "estimate", items: [] };
  const errors = keep.errors || [];
  const kept = (src, error) => ({ ...keep, source, fetchedAt: fetchedIso, status: "stale", errors: noteError(errors, src, error, fetchedIso) });
  if (!parsed || parsed.error) return kept("mis", parsed?.error || "fetch_failed");
  if (!parsed.basis?.pool?.length) {
    // 權重還沒算好不是失敗；KV 讀不到才是。
    if (keep.items?.length) return kept(parsed.basisError ? "kv" : "mis", parsed.basisError || "weights_basis_missing");
    return {
      source, method: "estimate", fetchedAt: fetchedIso, status: "partial", reason: "weights_not_prepared",
      errors: parsed.basisError ? noteError(errors, "kv", parsed.basisError, fetchedIso) : errors, items: [],
    };
  }
  if (!indexUsable(twse) || !(twse.prevClose > 0)) return kept("mis", `index_${twse?.error || "unavailable"}`);
  // MIS 大盤停更時每分鐘回同一個 tlong，合併後仍是 ok；拿個股時間比才看得出來。
  const newestStock = Object.values(parsed.stocks || {}).reduce((max, q) => (q?.asOf > max ? q.asOf : max), "");
  if (Date.parse(newestStock) - Date.parse(twse.asOf) > STALE_AFTER_MS) return kept("mis", "index_stale");
  const indexPrev = twse.prevClose;
  const before = new Map((keep.items || []).map((it) => [it.code, it]));
  const items = parsed.basis.pool.slice(0, WEIGHT_TOP).map(({ code, name, weight }) => {
    const q = parsed.stocks?.[code];
    const old = before.get(code);
    const regressed = old?.price > 0 && old.asOf && q?.asOf && q.asOf < old.asOf;
    // 錯誤照實際缺的寫：沒有列、沒有成交價、沒有昨收（算不出漲跌幅）是不同原因。
    const problem = !q ? "mis_missing_row" : !(q.price > 0) ? "no_trade_price" : !(q.prevClose > 0) ? "mis_missing_fields:prevClose" : regressed ? "source_time_regressed" : null;
    let quote;
    if (!problem) quote = { price: q.price, prevClose: q.prevClose, asOf: q.asOf };
    else if (old?.price > 0) quote = { price: old.price, prevClose: old.prevClose, asOf: old.asOf, error: problem };
    else quote = { price: q?.price > 0 ? q.price : null, prevClose: q?.prevClose ?? null, asOf: q?.asOf ?? null, error: problem };
    const pct = quote.price > 0 && quote.prevClose > 0 ? (quote.price - quote.prevClose) / quote.prevClose : null;
    return {
      code, name,
      weightPct: Math.round(weight * 1e5) / 1e3,
      ...quote,
      changePct: pct == null ? null : round2(pct * 100),
      points: pct == null ? null : round2(indexPrev * weight * pct),
    };
  });
  const priced = items.filter((it) => it.points != null);
  const top = priced.length ? round2(priced.reduce((s, it) => s + it.points, 0)) : null;
  const tsmc = items.find((it) => it.code === TSMC)?.points ?? null;
  const indexChange = twse.change ?? null;
  const asOf = items.reduce((max, it) => (!it.error && it.asOf > max ? it.asOf : max), "");
  return {
    source,
    method: "estimate",
    basisDay: parsed.basis.basisDay,
    asOf: asOf || twse.asOf,
    fetchedAt: fetchedIso,
    status: "ok",
    errors,
    indexPrevClose: indexPrev,
    indexChange,
    indexAsOf: twse.asOf,
    items,
    topPoints: top,
    othersPoints: top != null && indexChange != null && priced.length === items.length ? round2(indexChange - top) : null,
    tsmcPoints: tsmc,
    indexChangeExTsmc: tsmc != null && indexChange != null ? round2(indexChange - tsmc) : null,
  };
}

// ── 台指期近月與基差 ────────────────────────────────────────

/** MIS 期貨代號 TX + 月(2 碼) + 年尾數，例如 TX126 = 2026-12；年份取離今天最近的那個十年。 */
export function contractMonthOf(code, today) {
  const m = /^TX(\d{2})(\d)$/.exec(String(code || ""));
  if (!m) return null;
  const month = Number(m[1]);
  if (month < 1 || month > 12) return null;
  const year = Number(today.slice(0, 4));
  let y = Math.floor(year / 10) * 10 + Number(m[2]);
  if (y < year - 1) y += 10;
  return `${y}-${pad(month)}`;
}

/** contractMonthOf 的反向：2026-12 → TX126，期交所日報的合約跟 MIS 對得上。 */
export const contractCodeOf = (contractMonth) => {
  const m = /^(\d{4})-(\d{2})$/.exec(contractMonth || "");
  return m ? `TX${m[2]}${m[1].slice(-1)}` : null;
};

/** futures_side.txt → 近月台指期欄位或 { error }。這個檔沒有 tlong，用 d + t 組台北時間。 */
export function parseMisFutures(json, today) {
  const rows = Array.isArray(json?.msgArray) ? json.msgArray : [];
  const row = rows.find((r) => /^TX\d{3}$/.test(r?.c || ""));
  if (!row) return { error: "futures_missing_row" };
  const day = misDay(row);
  if (day !== today) return { error: "mis_not_today", sourceDay: day };
  const price = num(row.z);
  const time = /^\d{2}:\d{2}:\d{2}$/.test(row.t || "") ? row.t : null;
  if (price == null || !time) return { error: "mis_missing_fields" };
  const prevSettle = num(row.y);
  return {
    asOf: new Date(`${day}T${time}+08:00`).toISOString(),
    contract: row.c,
    name: String(row.n || row.c),
    contractMonth: contractMonthOf(row.c, today),
    price,
    prevSettle,
    change: prevSettle != null ? round2(price - prevSettle) : null,
    changePct: prevSettle ? round2(((price - prevSettle) / prevSettle) * 100) : null,
    high: num(row.h),
    low: num(row.l),
  };
}

export const basisOf = (futuresPrice, indexPrice) => {
  if (!(futuresPrice > 0) || !(indexPrice > 0)) return { basis: null, basisPct: null };
  const basis = round2(futuresPrice - indexPrice);
  return { basis, basisPct: round2((basis / indexPrice) * 100) };
};

const sameTaipeiMinute = (a, b) => {
  const ta = Date.parse(a || ""), tb = Date.parse(b || "");
  return Number.isFinite(ta) && Number.isFinite(tb) && Math.floor((ta + 8 * 3600000) / 60000) === Math.floor((tb + 8 * 3600000) / 60000);
};

/**
 * 盤前（08:45 起）與盤中寫的是同一份 intraday:<day>.market.futures，都走這裡：
 * 來源時間比已存的舊（邊緣快取回舊檔）就保留舊值標 stale；同一個合約缺的昨結算／高低沿用上一筆、標 partial。
 * 基差只用同一分鐘（台北日期＋分鐘）的大盤，否則附 basisReason，避免拿舊指數配新期貨；盤前沒有大盤。
 */
export function mergeFutures(prev, parsed, twse, fetchedAt, source = "twse-mis-futures") {
  const fetchedIso = fetchedAt.toISOString();
  const keep = prev && typeof prev === "object" ? prev : {};
  const errors = keep.errors || [];
  const kept = (error) => ({ ...keep, source, fetchedAt: fetchedIso, status: "stale", errors: noteError(errors, "mis", error, fetchedIso) });
  if (!parsed || parsed.error) return kept(parsed?.error || "fetch_failed");
  if (keep.asOf && parsed.asOf < keep.asOf) return kept("source_time_regressed");
  const fields = { ...parsed };
  const missing = keepMissing(fields, keep.contract === parsed.contract ? keep : null, FUTURES_OPTIONAL_FIELDS, "prevSettle");
  let basisReason = null;
  if (!indexUsable(twse)) basisReason = `index_${twse?.error || "unavailable"}`;
  else if (!sameTaipeiMinute(parsed.asOf, twse.asOf)) basisReason = "index_time_mismatch";
  const indexPrice = basisReason ? null : twse.price;
  return {
    source,
    fetchedAt: fetchedIso,
    status: missing.length ? "partial" : "ok",
    errors,
    ...fields,
    ...(missing.length ? { missing } : {}),
    indexPrice,
    indexAsOf: twse?.asOf ?? null,
    ...basisOf(parsed.price, indexPrice),
    basisReason,
  };
}

const FUTURES_OPTIONAL_FIELDS = ["prevSettle", "high", "low"];
