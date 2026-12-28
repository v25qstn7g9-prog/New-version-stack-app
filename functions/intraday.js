/**
 * functions/intraday.js — 盤中分時資料暫存（給 MCP 的 intraday_bars 用）
 *
 * 為什麼需要它：
 *   App 前端雖然每 15 秒讀一次價，但讀完就顯示、不保存；伺服器端也只有「最新一筆」
 *   的短暫快取，沒有任何分時歷史。這支模組讓 Cron Trigger 在台股盤中每分鐘醒來一次，
 *   在這一分鐘內每 15 秒取樣一次（共 4 筆），整理成 1 分鐘 K（開高低收）存進 KV。
 *   AI 要看 5／10／15 分 K 時，由 intraday_bars 從這些 1 分鐘 K 合成。
 *
 * 取樣只依賴既有的 /quote 邏輯（functions/quote.js，自帶 15 秒快取），不會多打證交所。
 *
 * KV：沿用 health_kv，不另外申請 namespace。
 *   intraday:<YYYY-MM-DD>   { v:1, day, bars:{ <代號>: [[HH:MM, o, h, l, c, n], ...] } }
 *   - 每天只有一個 key、每分鐘覆寫一次 → 一個交易日約 271 次寫入（帳號共用的 KV 每日寫入額度有限）
 *   - 36 小時 TTL：只暫存「今天（以及盤後／隔天早上還看得到昨天）」，之後自動消失
 *
 * 只寫在盤中（台北 09:00–13:45、週一到週五）；休市日抓到的報價不是今天的，會被丟掉、不寫入。
 * 只收證交所當下的成交價（priceSource "last"）。證交所讀不到時 /quote 會用 Yahoo 延遲價或稍早的價格頂著給畫面看，
 * 那些寫進分 K 會讓走勢來回跳，所以那一分鐘就空著。
 */
import { onRequestGet as quoteGet } from "./quote.js";
import { marketClosed } from "./market-calendar.js";
import { setPriceQualityCard } from "./health-check.js";

// 每分鐘一次的盤中 cron（UTC 01:00–05:59 = 台北 09:00–13:59；程式內再收斂到 13:45）。
// 星期欄一定要用 MON-FRI：Cloudflare 的數字星期 1 = 週日，寫 1-5 會變成週日到週四、週五不跑。
// worker.js 用這個字串判斷是哪個 cron 觸發的，wrangler.jsonc 裡必須完全一樣。
export const INTRADAY_CRON = "* 1-5 * * MON-FRI";

export const DEFAULT_INTRADAY_SYMBOLS = ["0050", "0056", "2330", "TAIEX"];
export const ALLOWED_INTERVALS = [1, 5, 10, 15, 30, 60];

const KV_PREFIX = "intraday:";
const STATUS_KEY = "intraday-status";
// 同一種結果連續出現時，最多每 10 分鐘更新一次 lastAt，避免每分鐘多寫一次 KV。
const STATUS_REFRESH_MS = 10 * 60 * 1000;
const ARCHIVE_PREFIX = "intraday5:";
const TTL_SECONDS = 60 * 60 * 36;
// 90 個日曆天 ≈ 60 個交易日
const ARCHIVE_TTL_SECONDS = 90 * 24 * 60 * 60;
// 收盤後等幾分鐘再封存，讓最後一根 1 分 K（13:45）已寫進 KV 並傳播完成
const ARCHIVE_AFTER_MINUTE = 13 * 60 + 50;
const ARCHIVE_INTERVAL = 5;
const SAMPLES_PER_RUN = 4;
const SAMPLE_GAP_MS = 15 * 1000;
const OPEN_MINUTE = 9 * 60;
const CLOSE_MINUTE = 13 * 60 + 45;
const SYMBOL_RE = /^[A-Z0-9]{2,10}$/;

// ── 時間 ────────────────────────────────────────────────

function taipei(now) {
  const t = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return {
    day: `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`,
    weekday: t.getUTCDay(),
    minuteOfDay: t.getUTCHours() * 60 + t.getUTCMinutes(),
    label: `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`,
  };
}

/** 台北時間週一到週五 09:00–13:45（含）才記錄。 */
export function isRecordingWindow(now = new Date()) {
  const p = taipei(now);
  return p.weekday >= 1 && p.weekday <= 5 && p.minuteOfDay >= OPEN_MINUTE && p.minuteOfDay <= CLOSE_MINUTE;
}

function labelToMinute(label) {
  const m = /^(\d{2}):(\d{2})$/.exec(label || "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
}

function minuteToLabel(minute) {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

// ── 代號 ────────────────────────────────────────────────

export function intradaySymbols(env) {
  const raw = String(env?.INTRADAY_SYMBOLS || "");
  const list = raw
    ? raw.split(",").map((s) => s.trim().toUpperCase()).filter((s) => SYMBOL_RE.test(s))
    : DEFAULT_INTRADAY_SYMBOLS;
  const unique = [...new Set(list)].slice(0, 12);
  return unique.length ? unique : DEFAULT_INTRADAY_SYMBOLS;
}

// ── 追蹤清單：預設／環境變數 + 所有同步使用者的台股持股（相同的只記一次）────────────
//
// 收集器每分鐘取價時，除了預設那幾檔，還會把「所有同步使用者目前持有的台股」也一起記下來；
// 大家都有的股票（例如 0050）只在清單裡出現一次、只取一次價、只存一份分時資料。
// 這樣使用者把 App 收在背景時，打開 App 後仍然能用伺服器存的分時資料補回當時的因子樣本。
//
// KV intraday-symbols：{ v:1, day, at, symbols:[...] }，只存股票代號（公開資訊），不含股數、金額或 token。
// 每天第一次執行、或超過 6 小時就重新掃描一次同步快照；掃描失敗就沿用舊清單或預設清單，絕不影響分時收集。
const TRACKED_KEY = "intraday-symbols";
const TRACKED_REFRESH_MS = 6 * 60 * 60 * 1000;
const TRACKED_TTL_SECONDS = 60 * 60 * 24 * 3;
export const MAX_TRACKED_SYMBOLS = 30;
const SYNC_PREFIX = "portfolio-sync:";
const TW_SYMBOL_RE = /^[0-9]{4,6}[A-Z]?$/;

/**
 * perUser: 每位使用者持有的代號清單（陣列的陣列）。
 * 回傳去重後的清單：被越多人持有的排越前面，同票數按代號排序，最多 max 檔。
 */
export function mergeTrackedSymbols(perUser, max = MAX_TRACKED_SYMBOLS) {
  const count = new Map();
  for (const list of perUser || []) {
    for (const sym of new Set((list || []).map((x) => String(x || "").trim().toUpperCase()))) {
      if (TW_SYMBOL_RE.test(sym)) count.set(sym, (count.get(sym) || 0) + 1);
    }
  }
  return [...count.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([sym]) => sym);
}

async function scanSnapshotSymbols(env) {
  const lists = [];
  let cursor;
  for (let i = 0; i < 20; i++) {
    const page = await env.health_kv.list({ prefix: SYNC_PREFIX, cursor });
    for (const k of page.keys || []) {
      try {
        const raw = await env.health_kv.get(k.name);
        const snap = raw ? JSON.parse(raw) : null;
        const holdings = Array.isArray(snap?.holdings) ? snap.holdings : (Array.isArray(snap?.dataset?.holdings) ? snap.dataset.holdings : []);
        lists.push(holdings.filter((h) => Number(h?.shares ?? 1) > 0).map((h) => h?.symbol));
      } catch { /* 一份壞快照不影響其他人 */ }
    }
    if (page.list_complete || !page.cursor) break;
    cursor = page.cursor;
  }
  return lists;
}

/**
 * 這一分鐘要記錄的代號：intradaySymbols(env) + 同步使用者持股（去重、最多 30 檔）。
 * refresh=false 時只讀已存的清單、不掃描（健康檢查用）。
 */
export async function resolveIntradaySymbols(env, now = new Date(), { refresh = true, scan } = {}) {
  const base = intradaySymbols(env);
  if (!env?.health_kv) return base;
  const today = taipei(now).day;
  let doc = null;
  try {
    const raw = await env.health_kv.get(TRACKED_KEY);
    doc = raw ? JSON.parse(raw) : null;
  } catch { doc = null; }
  const at = Date.parse(doc?.at || "");
  const fresh = doc && doc.day === today && Number.isFinite(at) && now.getTime() - at < TRACKED_REFRESH_MS;
  if (refresh && !fresh) {
    try {
      const lists = await (scan || scanSnapshotSymbols)(env);
      doc = { v: 1, day: today, at: now.toISOString(), symbols: mergeTrackedSymbols(lists) };
      await env.health_kv.put(TRACKED_KEY, JSON.stringify(doc), { expirationTtl: TRACKED_TTL_SECONDS });
    } catch { /* 掃描失敗：沿用舊清單（若有）或只用預設 */ }
  }
  const extra = Array.isArray(doc?.symbols) ? doc.symbols.filter((x) => TW_SYMBOL_RE.test(String(x))) : [];
  return [...new Set([...base, ...extra])].slice(0, MAX_TRACKED_SYMBOLS);
}

// ── 純函式：取樣 → 1 分鐘 K → 合成 N 分 K ───────────────────

/**
 * 一分鐘內的幾筆價格 → [HH:MM, o, h, l, c, n]；沒有有效價格回 null。
 * 有當日累計成交量時多存兩格 → [HH:MM, o, h, l, c, n, 1, 累計量]（第 7 格是分鐘數，aggregateBars 本來就讀）。
 */
export function buildMinuteBar(label, prices, cumVolume) {
  const valid = (prices || []).filter((p) => Number.isFinite(p) && p > 0);
  if (!valid.length) return null;
  const bar = [label, valid[0], Math.max(...valid), Math.min(...valid), valid[valid.length - 1], valid.length];
  return Number.isFinite(cumVolume) && cumVolume >= 0 ? [...bar, 1, cumVolume] : bar;
}

/** 把一根分鐘 K 併進當天資料（同一分鐘會覆寫，結果依時間排序）。 */
export function mergeBar(rows, bar) {
  const next = (rows || []).filter((r) => r[0] !== bar[0]);
  next.push(bar);
  next.sort((a, b) => labelToMinute(a[0]) - labelToMinute(b[0]));
  return next;
}

/**
 * 1 分鐘 K → N 分 K。以 09:00 為起點對齊（例如 5 分 K = 09:00、09:05 …）。
 * 每根的 samples 是它包含的 15 秒取樣總數，用來看資料密不密（缺漏時會偏低）。
 * 成交量：每根 K 的量 = 這根最後一筆累計量 − 這根開始前最後一筆累計量（中間偶爾漏一分鐘沒關係，累計量會補上）。
 * 開始前那筆要在這根的前一分鐘；當天第一根 09:00 沒有前一筆時，量 = 這根的累計量（含開盤集合競價）。
 * 已收完的 K，最後一筆累計量要在這根最後一分鐘，不然尾端的量會算到下一根（下一根也就因為開始前那筆太早而不給量）。
 * 累計量變少（資料異常）也不給量。算不出來就不給量，寧可空著。封存的 5 分 K 轉回來時第 9 格是已算好的量，直接加總，有一根沒量整根就不給。
 */
export function aggregateBars(rows, interval) {
  const out = [];
  let cur = null;
  let lastCum = null;
  const list = (rows || []).filter((row) => Number.isFinite(labelToMinute(row[0])));
  for (const row of list) {
    const [label, o, h, l, c, n, m = 1] = row;
    const minute = labelToMinute(label);
    const start = OPEN_MINUTE + Math.floor((minute - OPEN_MINUTE) / interval) * interval;
    if (!cur || cur.startMinute !== start) {
      cur = { startMinute: start, time: minuteToLabel(start), open: o, high: h, low: l, close: c, samples: n, minutes: m,
        base: lastCum && lastCum.minute >= start - 1 ? lastCum.cum : null, end: null, bad: false, given: row.length > 8 ? 0 : null };
      out.push(cur);
    } else {
      cur.high = Math.max(cur.high, h);
      cur.low = Math.min(cur.low, l);
      cur.close = c;
      cur.samples += n;
      cur.minutes += m;
    }
    if (row.length > 8) {
      cur.given = cur.given == null || !Number.isFinite(row[8]) || row[8] < 0 ? null : cur.given + row[8];
      continue;
    }
    if (Number.isFinite(row[7]) && row[7] >= 0) {
      if (cur.base == null && !lastCum && minute === OPEN_MINUTE) cur.base = 0;
      if (lastCum && row[7] < lastCum.cum) cur.bad = true;
      cur.end = { minute, cum: row[7] };
      lastCum = { minute, cum: row[7] };
    }
  }
  return out.map(({ startMinute, base, end, bad, given, ...bar }, i) => {
    let volume = given;
    if (volume == null && !bad && base != null && end && end.cum >= base) {
      const closed = i < out.length - 1;
      if (!closed || end.minute === startMinute + interval - 1) volume = end.cum - base;
    }
    return volume == null ? bar : { ...bar, volume };
  });
}

// ── 取價 ────────────────────────────────────────────────

async function defaultFetchQuotes(env, symbols) {
  const url = new URL("https://asset-app.local/quote");
  url.searchParams.set("symbols", symbols.join(","));
  const res = await quoteGet({ request: new Request(url), env });
  const data = await res.json().catch(() => null);
  return data && data.quotes ? data : { quotes: {} };
}

/**
 * 當日累計成交量（證交所 MIS 的 v，個股與 ETF 單位是張）。只收證交所來源：Yahoo 備援的量單位不同；
 * 加權指數的 v 單位不明，不收。日期與過期的判斷和價格相同。
 */
export function usableVolumes(data, today) {
  const out = {};
  for (const [sym, q] of Object.entries(data?.quotes || {})) {
    if (!q || q.isStale === true || q.source !== "TWSE" || sym === "TAIEX") continue;
    const volume = Number(q.volume);
    if (q.volume == null || !Number.isFinite(volume) || volume < 0) continue;
    const asOf = q.asOfDate ? new Date(q.asOfDate) : null;
    if (!asOf || Number.isNaN(asOf.getTime()) || taipei(asOf).day !== today) continue;
    out[sym] = volume;
  }
  return out;
}

/** 從 /quote 回應裡挑出「今天的、非過期」的價格；休市日／過期資料回空物件。 */
export function usablePrices(data, today) {
  const out = {};
  for (const [sym, q] of Object.entries(data?.quotes || {})) {
    if (!q || q.isStale === true) continue;
    const price = Number(q.price);
    if (!Number.isFinite(price) || price <= 0) continue;
    const asOf = q.asOfDate ? new Date(q.asOfDate) : null;
    if (!asOf || Number.isNaN(asOf.getTime())) continue;
    if (taipei(asOf).day !== today) continue;
    out[sym] = price;
  }
  return out;
}

/** 分 K 只收證交所當下的成交價；usablePrices 另外給每日紀錄用，那邊仍接受 Yahoo 收盤價。 */
export function livePrices(data, today) {
  return Object.fromEntries(Object.entries(usablePrices(data, today)).filter(([sym]) => data.quotes[sym].priceSource === "last"));
}

// ── 寫入（cron 每分鐘呼叫一次）────────────────────────────────

/**
 * 在這一分鐘內每 15 秒取樣一次，合成 1 分鐘 K 後寫進 KV。
 * 可注入 fetchQuotes / sleep / now 方便測試。
 */
// 休市判斷：true = 休市、false = 開盤、null = 查不到（查不到時照常記錄，由報價日期把關）。
async function defaultMarketClosed(ymd) {
  return marketClosed(ymd);
}

// ── 報價品質：盤中持股是不是拿到「真實成交價」──────────────
// 只算 09:05～13:25（避開開盤與收盤集合競價）；連續 5 分鐘有持股不是真實成交價就開警示卡。
export const QUALITY_FROM = 9 * 60 + 5;
export const QUALITY_TO = 13 * 60 + 25;
export const QUALITY_STREAK = 5;
const WHY = { open: "只有開盤價", "last-seen": "一直沿用之前的成交價", bid: "只有最佳買價", ask: "只有最佳賣價", prev: "退回昨收", yahoo: "只有 Yahoo 延遲價" };
export function priceQuality(data, symbols, day) {
  const bad = [];
  for (const sym of symbols) {
    const q = data?.quotes?.[sym];
    let why = null;
    if (!q || !(Number(q.price) > 0)) why = "沒有報價";
    else if (q.isStale === true) why = "過期（待更新）";
    else if (q.asOfDate && taipei(new Date(q.asOfDate)).day !== day) why = "不是今天的報價";
    else if (q.priceSource !== "last") why = WHY[q.priceSource] || `來源 ${q.priceSource || "不明"}`;
    if (why) bad.push(`${sym} ${why}`);
  }
  return bad;
}
// 回傳新的狀態與這一分鐘要不要開／關卡片。
export function nextQuality(prev, bad, minuteLabel) {
  const p = prev && typeof prev === "object" ? prev : {};
  if (!bad.length) return { state: { streak: 0, cardOpen: false }, action: p.cardOpen ? "close" : null };
  const streak = (Number(p.streak) || 0) + 1;
  const state = { streak, since: p.streak ? p.since : minuteLabel, bad: bad.slice(0, 6), cardOpen: Boolean(p.cardOpen) };
  if (streak >= QUALITY_STREAK && !p.cardOpen) { state.cardOpen = true; return { state, action: "open" }; }
  return { state, action: null };
}

export async function recordIntradayMinute(env, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  if (!isRecordingWindow(now)) return { ok: true, skipped: "outside_market_hours" };
  // 平日的國定假日／補假（例如國慶補假）也不開盤：查證交所休市表（邊緣快取 6 小時），休市就不取價。
  const marketClosed = deps.marketClosed || defaultMarketClosed;
  if ((await marketClosed(taipei(now).day)) === true) return { ok: true, skipped: "holiday" };

  const symbols = await resolveIntradaySymbols(env, now, { scan: deps.scanSymbols });
  const fetchQuotes = deps.fetchQuotes || ((syms) => defaultFetchQuotes(env, syms));
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const start = taipei(now);

  // 一次取價就寫。Cron 若在函式裡睡 45 秒，免費方案常在 put 之前被掐掉。
  const samples = Object.fromEntries(symbols.map((s) => [s, []]));
  let raw = null;
  let volumes = {};
  try {
    raw = await fetchQuotes(symbols);
    const prices = livePrices(raw, start.day);
    for (const [sym, price] of Object.entries(prices)) if (samples[sym]) samples[sym].push(price);
    volumes = usableVolumes(raw, start.day);
  } catch {
    // 取價失敗就不寫入。
  }
  const checkQuality = start.minuteOfDay >= QUALITY_FROM && start.minuteOfDay <= QUALITY_TO;
  const bad = checkQuality ? priceQuality(raw, symbols, start.day) : [];
  const priceCard = deps.priceCard || ((open, detail) => setPriceQualityCard(env, { open, detail }));
  // 品質狀態跟著當天的分 K 文件一起寫（本來每分鐘就會寫一次），不多耗 KV 寫入額度。
  const applyQuality = async (doc) => {
    if (!checkQuality) return;
    const { state, action } = nextQuality(doc.quality, bad, start.label);
    doc.quality = state;
    if (action === "open") await priceCard(true, `${state.since} 起連續 ${state.streak} 分鐘：${state.bad.join("、")}`).catch(() => {});
    if (action === "close") await priceCard(false, "").catch(() => {});
  };

  const bars = {};
  for (const sym of symbols) {
    const bar = buildMinuteBar(start.label, samples[sym], volumes[sym]);
    if (bar) bars[sym] = bar;
  }
  const key = KV_PREFIX + start.day;
  const readDoc = async () => {
    let d = null;
    try {
      const text = await env.health_kv.get(key);
      d = text ? JSON.parse(text) : null;
    } catch {
      d = null;
    }
    return !d || d.day !== start.day || typeof d.bars !== "object" ? { v: 1, day: start.day, bars: {} } : d;
  };
  if (!Object.keys(bars).length) {
    // 這一分鐘完全沒有可用報價：盤中仍要記品質（連續失敗也要警示）。
    if (checkQuality) {
      const doc = await readDoc();
      await applyQuality(doc);
      await env.health_kv.put(key, JSON.stringify(doc), { expirationTtl: TTL_SECONDS });
    }
    return { ok: true, skipped: "no_fresh_quotes" };
  }

  const doc = await readDoc();
  for (const [sym, bar] of Object.entries(bars)) doc.bars[sym] = mergeBar(doc.bars[sym], bar);
  await applyQuality(doc);

  await env.health_kv.put(key, JSON.stringify(doc), { expirationTtl: TTL_SECONDS });
  return { ok: true, recorded: Object.keys(bars), minute: start.label };
}


// ── 收盤封存 5 分 K（留約 60 個交易日）────────────────────────

export async function archiveIntradayDay(env, now = new Date()) {
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  const p = taipei(now);
  // 13:50 之後封存「今天」；更早（例如每日 08:00 的 cron）封存「前一個日曆日」當保險，
  // 休市日沒有 1 分 K，會回 no_intraday。
  const day = p.minuteOfDay >= ARCHIVE_AFTER_MINUTE ? p.day : taipei(new Date(now.getTime() - 24 * 60 * 60 * 1000)).day;
  if (day === p.day && (p.weekday < 1 || p.weekday > 5)) return { ok: true, skipped: "weekend" };
  const archiveKey = ARCHIVE_PREFIX + day;
  try {
    const existing = await env.health_kv.get(archiveKey);
    if (existing) return { ok: true, skipped: "already_archived", day };
  } catch {
    // 讀封存失敗就當沒有，下面再寫一次。
  }

  let doc = null;
  try {
    const raw = await env.health_kv.get(KV_PREFIX + day);
    doc = raw ? JSON.parse(raw) : null;
  } catch {
    doc = null;
  }
  if (!doc || !doc.bars || typeof doc.bars !== "object") {
    return { ok: true, skipped: "no_intraday", day };
  }

  const bars = {};
  for (const [sym, rows] of Object.entries(doc.bars)) {
    if (!Array.isArray(rows) || !rows.length) continue;
    bars[sym] = aggregateBars(rows, ARCHIVE_INTERVAL);
  }
  if (!Object.keys(bars).length) return { ok: true, skipped: "empty_bars", day };

  await env.health_kv.put(archiveKey, JSON.stringify({
    v: 2,
    day,
    interval: ARCHIVE_INTERVAL,
    archivedAt: now.toISOString(),
    bars,
  }), { expirationTtl: ARCHIVE_TTL_SECONDS });
  return { ok: true, archived: Object.keys(bars), day };
}

function fromArchiveDoc(doc, interval, wanted, limit) {
  const bars = {};
  const recorded = {};
  const missing = [];
  for (const sym of wanted) {
    const rows = doc.bars[sym];
    if (!rows || !rows.length) {
      missing.push(sym);
      continue;
    }
    const asMinute = rows.map((b) => [b.time, b.open, b.high, b.low, b.close, b.samples || 1, b.minutes || 5, null, b.volume ?? null]);
    const out = interval === 5 ? rows.map(({ time, open, high, low, close, samples, minutes, volume }) => ({
      time, open, high, low, close, samples: samples || 0, minutes: minutes || 5,
      ...(Number.isFinite(volume) && volume >= 0 ? { volume } : {}),
    })) : aggregateBars(asMinute, interval);
    bars[sym] = out.slice(-limit);
    recorded[sym] = { firstMinute: rows[0].time, lastMinute: rows[rows.length - 1].time, fiveMinuteBars: rows.length, source: "archive5" };
  }
  return { bars, recorded, missing };
}

// ── Cron 心跳：記錄每次排程跑完的結果，沒資料時才看得出「為什麼」────────

/** 把 recordIntradayMinute 的回傳（或例外）整理成一個短標籤。 */
export function describeIntradayRun(result) {
  if (result && Array.isArray(result.recorded) && result.recorded.length) return { kind: "recorded", detail: null };
  if (result && result.skipped) return { kind: `skipped:${result.skipped}`, detail: null };
  if (result && result.error) return { kind: "error", detail: String(result.error).slice(0, 160) };
  if (result && result.ok === false) return { kind: `failed:${result.reason || "unknown"}`, detail: null };
  return { kind: "unknown", detail: null };
}

// 證交所時好時壞時，這兩種結果會每分鐘互換，視為同一種，避免每次都寫 KV。
const FLAPPING_KINDS = ["recorded", "skipped:no_fresh_quotes"];

/**
 * 結果種類改變，或同一種結果超過 10 分鐘沒更新時才寫 KV（平常幾乎不增加寫入）。
 * 任何失敗都吞掉：心跳不能反過來拖垮分 K 記錄。
 */
export async function noteIntradayRun(env, result, now = new Date()) {
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  try {
    const { kind, detail } = describeIntradayRun(result);
    let prev = null;
    try {
      const raw = await env.health_kv.get(STATUS_KEY);
      prev = raw ? JSON.parse(raw) : null;
    } catch {
      prev = null;
    }
    const nowIso = now.toISOString();
    const same = prev && prev.kind === kind;
    const flapping = prev && FLAPPING_KINDS.includes(prev.kind) && FLAPPING_KINDS.includes(kind);
    if ((same || flapping) && now.getTime() - Date.parse(prev.lastAt) < STATUS_REFRESH_MS) return { ok: true, wrote: false };
    const doc = { v: 1, kind, detail, since: same ? prev.since : nowIso, lastAt: nowIso };
    await env.health_kv.put(STATUS_KEY, JSON.stringify(doc), { expirationTtl: TTL_SECONDS });
    return { ok: true, wrote: true };
  } catch {
    return { ok: false, reason: "status_write_failed" };
  }
}

export async function readIntradayStatus(env) {
  if (!env?.health_kv) return null;
  try {
    const raw = await env.health_kv.get(STATUS_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

// ── 健康狀態（公開 /api/health 使用；不含價格或持股）────────────────

function continuityStats(rows) {
  const valid = (Array.isArray(rows) ? rows : []).filter((r) => Array.isArray(r) && Number.isFinite(labelToMinute(r[0])));
  if (!valid.length) return { bars: 0, firstMinute: null, lastMinute: null, gaps: 0 };
  const minutes = [...new Set(valid.map((r) => labelToMinute(r[0])))].sort((a, b) => a - b);
  let gaps = 0;
  for (let i = 1; i < minutes.length; i += 1) gaps += Math.max(0, minutes[i] - minutes[i - 1] - 1);
  return {
    bars: minutes.length,
    firstMinute: minuteToLabel(minutes[0]),
    lastMinute: minuteToLabel(minutes[minutes.length - 1]),
    gaps,
  };
}

/**
 * 回傳分 K 收集器健康摘要。只暴露收集進度與連續性，不包含價格、持股或 token。
 * 盤中允許 Cron 最多落後 2 分鐘；超過就標記 degraded。
 */
async function readIntradayHealthCore(env, now = new Date()) {
  const p = taipei(now);
  const symbols = await resolveIntradaySymbols(env, now, { refresh: false });
  const base = {
    ok: true,
    day: p.day,
    recordingWindow: isRecordingWindow(now),
    expectedSymbols: symbols,
    observedAt: now.toISOString(),
  };
  if (!env?.health_kv) return { ...base, ok: false, status: "unavailable", reason: "no_kv" };

  let doc = null;
  try {
    const raw = await env.health_kv.get(KV_PREFIX + p.day);
    doc = raw ? JSON.parse(raw) : null;
  } catch {
    return { ...base, status: "unavailable", reason: "kv_read_failed" };
  }

  if (!doc || !doc.bars || typeof doc.bars !== "object") {
    const idle = p.weekday === 0 || p.weekday === 6 || p.minuteOfDay < OPEN_MINUTE;
    return {
      ...base,
      status: idle ? "idle" : "no_data",
      lastMinute: null,
      lagMinutes: null,
      missingSymbols: symbols,
      symbols: {},
    };
  }

  const symbolStats = {};
  const missingSymbols = [];
  let latest = null;
  let totalGaps = 0;
  for (const sym of symbols) {
    const stats = continuityStats(doc.bars[sym]);
    symbolStats[sym] = stats;
    if (!stats.bars) missingSymbols.push(sym);
    if (stats.lastMinute) {
      const m = labelToMinute(stats.lastMinute);
      latest = latest == null ? m : Math.max(latest, m);
    }
    totalGaps += stats.gaps;
  }

  const lastMinute = latest == null ? null : minuteToLabel(latest);
  const referenceMinute = p.minuteOfDay < OPEN_MINUTE
    ? null
    : Math.min(p.minuteOfDay, CLOSE_MINUTE);
  const lagMinutes = latest == null || referenceMinute == null ? null : Math.max(0, referenceMinute - latest);
  const postClose = p.minuteOfDay > CLOSE_MINUTE;
  const lagLimit = postClose ? 2 : 2;
  const degraded = missingSymbols.length > 0 || (lagMinutes != null && lagMinutes > lagLimit) || totalGaps > 0;

  return {
    ...base,
    status: degraded ? "degraded" : "healthy",
    lastMinute,
    lagMinutes,
    totalGaps,
    missingSymbols,
    symbols: symbolStats,
  };
}

/** 收集進度摘要 + 最近一次 Cron 執行結果（collector）。 */
export async function readIntradayHealth(env, now = new Date()) {
  const health = await readIntradayHealthCore(env, now);
  return { ...health, collector: await readIntradayStatus(env) };
}

// ── 讀取（MCP 工具 intraday_bars）────────────────────────────

export async function readIntradayBars(env, args = {}, now = new Date()) {
  const interval = Number(args.interval ?? 5);
  if (!ALLOWED_INTERVALS.includes(interval)) {
    return { ok: false, error: `interval 只能是 ${ALLOWED_INTERVALS.join("、")}（分鐘）` };
  }
  if (!env?.health_kv) return { ok: false, error: "沒有 KV 綁定，無法讀取盤中資料" };

  const today = taipei(now).day;
  const day = typeof args.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.date) ? args.date : today;
  let doc = null;
  try {
    const raw = await env.health_kv.get(KV_PREFIX + day);
    doc = raw ? JSON.parse(raw) : null;
  } catch {
    doc = null;
  }
  if (!doc || !doc.bars) {
    let archive = null;
    try {
      const raw = await env.health_kv.get(ARCHIVE_PREFIX + day);
      archive = raw ? JSON.parse(raw) : null;
    } catch {
      archive = null;
    }
    if (archive && archive.bars) {
      const wantedA = Array.isArray(args.symbols) && args.symbols.length
        ? args.symbols.map((s) => String(s).trim().toUpperCase())
        : Object.keys(archive.bars);
      const limitA = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 300) : 300;
      if (interval === 1) {
        return {
          ok: true,
          found: false,
          day,
          reason: "這一天只剩下收盤封存的 5 分 K，1 分 K 已過 36 小時暫存期限。",
        };
      }
      const packed = fromArchiveDoc(archive, interval, wantedA, limitA);
      return {
        ok: true,
        found: Object.keys(packed.bars).length > 0,
        day,
        interval,
        source: "archive5",
        bars: packed.bars,
        recorded: packed.recorded,
        missing: packed.missing,
        note: "這是收盤封存的 5 分 K（約留 60 日），不是當日 1 分暫存。",
      };
    }
    return {
      ok: true,
      found: false,
      day,
      reason: day === today
        ? "今天還沒有任何盤中紀錄（可能尚未開盤、今天休市，或排程剛啟用還沒累積資料）。不可用日 K 或即時報價冒充分 K。"
        : "這一天沒有盤中紀錄（1 分 K 只留約 36 小時；5 分 K 封存約 60 日）。",
      ...(day === today ? { collector: await readIntradayStatus(env) } : {}),
    };
  }

  const wanted = Array.isArray(args.symbols) && args.symbols.length
    ? args.symbols.map((s) => String(s).trim().toUpperCase())
    : Object.keys(doc.bars);
  const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 300) : 300;

  const bars = {};
  const recorded = {};
  const missing = [];
  for (const sym of wanted) {
    const rows = doc.bars[sym];
    if (!rows || !rows.length) {
      missing.push(sym);
      continue;
    }
    bars[sym] = aggregateBars(rows, interval).slice(-limit);
    recorded[sym] = { firstMinute: rows[0][0], lastMinute: rows[rows.length - 1][0], oneMinuteBars: rows.length };
  }

  return {
    ok: true,
    found: Object.keys(bars).length > 0,
    day,
    interval,
    bars,
    recorded,
    missing,
    note: "分 K 由 Cron 每分鐘內 15 秒取樣合成（每根 1 分鐘 K 最多 4 筆取樣），不是逐筆成交；high/low 可能比真實值略窄。最後一根可能尚未收完。",
  };
}
