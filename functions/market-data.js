/**
 * functions/market-data.js — 大盤資料的共用純函式（市場狀態、資料狀態、MIS／MI_5MINS 解析、量比）。
 *
 * 每個資料區塊都帶 source / asOf（來源時間）/ fetchedAt / status：
 *   ok       正常
 *   stale    盤中超過 STALE_AFTER_MS 沒更新，或這次抓取失敗（保留上一次的值並附 error）
 *   partial  比較基礎不足（例如前 5 日只拿到 3 天，或上櫃沒有每 5 秒統計）
 *   suspect  來源給的值不合理（例如累計量變少），沒有採用
 *   closed   不在盤中；收盤後沒更新是正常的，不算 stale
 */

// 盤中排程每分鐘跑一次；連續漏兩次才算 stale。
export const STALE_AFTER_MS = 3 * 60 * 1000;

const PRE_OPEN = 8 * 60 + 30;
const OPEN = 9 * 60;
const CLOSE = 13 * 60 + 30;
const FIXED_FROM = 14 * 60;
const FIXED_TO = 14 * 60 + 30;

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
 * 市場狀態（純函式）。holiday = { closed: true|false|null, reason }，來自休市行事曆；
 * closed 為 null（行事曆抓不到）時平日回 unknown，不猜。
 */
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
 */
export function isLiveSession(state, now, session = "open") {
  if (state?.session === session) return true;
  if (state?.session !== "unknown") return false;
  const m = taipeiParts(now).minuteOfDay;
  return session === "pre_open" ? m >= PRE_OPEN && m < OPEN : m >= OPEN && m < CLOSE;
}

/** 讀取時才決定 status：時段內看時間，確定不在時段內才 closed。 */
export function freshness(block, state, now, { session = "open", staleAfterMs = STALE_AFTER_MS } = {}) {
  if (!block) return null;
  if (!isLiveSession(state, now, session)) return "closed";
  if (block.status === "suspect") return "suspect";
  const asOf = Date.parse(block.asOf || "");
  if (!Number.isFinite(asOf) || now.getTime() - asOf > staleAfterMs) return "stale";
  if (block.error) return "stale";
  return block.status === "partial" ? "partial" : "ok";
}

/** 必要欄位檢查：回傳值為 null／非數字的欄位名稱（依物件鍵順序）。 */
export const missingFields = (obj) => Object.keys(obj).filter((k) => !Number.isFinite(obj[k]));

const num = (v) => {
  if (v == null) return null;
  const s = String(v).replace(/,/g, "").trim();
  if (!s || s === "-" || s === "--") return null;
  const x = Number(s);
  return Number.isFinite(x) ? x : null;
};
const round2 = (x) => (x == null ? null : Math.round(x * 100) / 100);

/** 漲跌與漲跌幅；沒有昨收就都是 null。 */
export const priceChange = (price, prevClose) => ({
  change: prevClose != null ? round2(price - prevClose) : null,
  changePct: prevClose ? round2(((price - prevClose) / prevClose) * 100) : null,
});

// ── MIS（mis.twse.com.tw getStockInfo）──────────────────────

export const MIS_CHANNELS = { twse: "tse_t00.tw", tpex: "otc_o00.tw" };
const MIS_CODES = { twse: "t00", tpex: "o00" };

/**
 * MIS 回應 → { twse, tpex }；每個市場是指數欄位與累計張數／筆數，缺欄位或不是今天的就回 { error }。
 * m 是累計成交量（張），r 是累計成交筆數；MIS 沒有盤中累計成交金額。
 */
export function parseMisIndices(json, today) {
  const rows = Array.isArray(json?.msgArray) ? json.msgArray : [];
  const out = {};
  for (const [market, code] of Object.entries(MIS_CODES)) {
    const row = rows.find((r) => r?.c === code);
    if (!row) { out[market] = { error: "mis_missing_row" }; continue; }
    const d = String(row.d || "");
    const day = /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : null;
    if (day !== today) { out[market] = { error: "mis_not_today", sourceDay: day }; continue; }
    const tlong = Number(row.tlong);
    const price = num(row.z);
    const prevClose = num(row.y);
    const lots = num(row.m);
    const trades = num(row.r);
    // 價格、累計張數、累計筆數少一項，這一分鐘就不能進序列：整筆不採用，由 mergeMarketMinute 保留舊值。
    const missing = missingFields({ tlong: Number.isFinite(tlong) && tlong > 0 ? tlong : null, price, lots, trades });
    if (missing.length) { out[market] = { error: `mis_missing_fields:${missing.join(",")}`, missing }; continue; }
    const time = /^\d{2}:\d{2}/.test(row.t || "") ? row.t.slice(0, 5) : taipeiParts(new Date(tlong)).label;
    out[market] = {
      asOf: new Date(tlong).toISOString(),
      time,
      price,
      prevClose,
      ...priceChange(price, prevClose),
      open: num(row.o),
      high: num(row.h),
      low: num(row.l),
      lots,
      trades,
    };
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
  const missing = OPTIONAL_INDEX_FIELDS.filter((k) => fields[k] == null);
  for (const k of missing) if (keep[k] != null) fields[k] = keep[k];
  if (missing.includes("prevClose") && fields.prevClose != null) Object.assign(fields, priceChange(fields.price, fields.prevClose));
  if (!missing.length) return { source, asOf: parsed.asOf, fetchedAt: fetchedIso, status: "ok", ...fields, turnover: next };
  return { source, asOf: parsed.asOf, fetchedAt: fetchedIso, status: "partial", ...fields, missing, turnover: next };
}

const OPTIONAL_INDEX_FIELDS = ["prevClose", "open", "high", "low"];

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

/** 5 秒列的時間 → 一天中的第幾秒；接受 "HH:MM:SS" 與 "HHMMSS"，格式不對回 -1。 */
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
 * 從尾端往回掃：時間先用 timeOf 讀，每分鐘只對最後一筆有效列呼叫 valuesOf 轉數字。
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

/** rwd 版（有 date 參數）：{ minutes } 或 { noData: true } 或 { error }。 */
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

/** 依時間排序的分鐘列 → (minuteOfDay) => 到那一分鐘為止最後一列，沒有就 null。時間只解析一次、查詢用二分搜尋。 */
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

/** 到 label 為止最後一列（label 之前沒有列就回 null）。 */
export const rowAt = (minutes, label) => minuteLookup(minutes)(labelToMinute(label));

/**
 * 量比與全日預估。days = [{ day, minutes }]（前 N 個交易日）。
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
