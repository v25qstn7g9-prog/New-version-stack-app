/**
 * functions/market-snapshot.js — 大盤快照：排程寫 KV、MCP 工具只讀 KV。
 *
 * KV（health_kv）：
 *   intraday:<day>.market   盤中每分鐘那一次寫入裡順便帶（不增加寫入次數）：
 *                           { v, twse, tpex, sectors, weights, futures, breadth }
 *                           twse／tpex 含指數欄位與 turnover [[HH:MM, 張, 筆], ...]
 *                           breadth 是漲跌家數：每批最近一次的家數＋每 5 分鐘一輪的加總
 *   market-daily:<day>      { v, day, calendar, prev5:{ twse, tpex }, weights, breadthCodes:{ twse, tpex },
 *                             final:{ twse, sectors, futures, breadth:{ twse, tpex } } }
 *                           08:00 寫一次（休市平日只記行事曆）；08:30–08:50 只在前 5 日、權重或代號清單不齊時補；
 *                           收盤後拿到當日 MI_5MINS 再寫一次（類股、期貨與漲跌家數收盤值跟著同一次寫）。
 *                           正常一天 2 次，最多 5 次。
 *
 * 資料只供個人使用，不轉散布。
 */
import { marketClosedStatus } from "./market-calendar.js";
import { fetchReport as fetchTaifexReport, regularCloseOf } from "./taifex-tx.js";
import {
  taipeiParts, labelToMinute, marketState, freshness, parseMisIndices, mergeMarketMinute,
  parseMi5Rwd, parseMi5OpenApi, rowAt, turnoverComparison, MIS_CHANNELS,
  SECTOR_CODES, parseMisSectors, mergeSectors, parseMiIndexSectors,
  computeWeights, parseMisStocks, mergeWeights, WEIGHT_TOP,
  parseMisFutures, mergeFutures, basisOf, settlementDateOf,
  breadthCodesFrom, breadthBatches, breadthSlot, countBreadth, mergeBreadth, parseTwseBreadthClose, parseTpexBreadthClose,
  BREADTH_MARKETS, BREADTH_BLOCKED,
} from "./market-data.js";

// worker.js 用字串比對分派；wrangler.jsonc 兩處 triggers 必須完全一樣。
// 台北 08:30–08:59 盤前
export const PRE_OPEN_CRON = "30-59 0 * * MON-FRI";
// 台北 15:00–19:30 每 30 分鐘，盤後資料
export const EVENING_CRON = "*/30 7-11 * * MON-FRI";

export const SNAPSHOT_SECTIONS = ["state", "index", "sectors", "weights", "futures", "breadth"];

const INTRADAY_PREFIX = "intraday:";
const DAILY_PREFIX = "market-daily:";
const DAILY_TTL_SECONDS = 10 * 24 * 60 * 60;
const PREV_DAYS = 5;
const MAX_LOOKBACK_DAYS = 14;
const MAX_MI5_FETCHES = 6;
// 證交所 rwd 短時間連打會被暫時封鎖 IP，循序且間隔送出。
const TWSE_GAP_MS = 2500;
const FETCH_TIMEOUT_MS = 8000;
const CLOSE_MINUTE = 13 * 60 + 30;
const LAST_EVENING_MINUTE = 19 * 60 + 30;
const PRE_OPEN_RETRY_EVERY = 10;

const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const MIS_INDEX_CHANNELS = [MIS_CHANNELS.twse, MIS_CHANNELS.tpex, ...SECTOR_CODES.map((c) => `tse_${c}.tw`)];
const MIS_STOCKS_URL = (channels) => `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${channels.join("|")}&json=1&delay=0`;
const MIS_URL = (stockCodes = []) => `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${[...MIS_INDEX_CHANNELS, ...stockCodes.map((c) => `tse_${c}.tw`)].join("|")}&json=1&delay=0`;
const MIS_FUTURES_URL = "https://mis.twse.com.tw/stock/data/futures_side.txt";
const MIS_REFERER = "https://mis.twse.com.tw/stock/index.jsp";
const MI5_URL = (day) => `https://www.twse.com.tw/rwd/zh/afterTrading/MI_5MINS?date=${day.replace(/-/g, "")}&response=json`;
const MI5_OPENAPI_URL = "https://openapi.twse.com.tw/v1/exchangeReport/MI_5MINS";
const MI_INDEX_URL = (day) => `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${day.replace(/-/g, "")}&type=IND&response=json`;
const SHARES_URL = "https://openapi.twse.com.tw/v1/opendata/t187ap03_L";
const DAY_ALL_URL = "https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL";
// 上櫃普通股清單：個股市值排行（約 140KB），比 mainboard_daily_close_quotes（約 5MB）小得多。
const TPEX_CODES_URL = "https://www.tpex.org.tw/openapi/v1/tpex_daily_market_value";
const MS_URL = (day) => `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${day.replace(/-/g, "")}&type=MS&response=json`;
const TPEX_HIGHLIGHT_URL = (day) => `https://www.tpex.org.tw/www/zh-tw/afterTrading/highlight?date=${encodeURIComponent(day.replace(/-/g, "/"))}&response=json`;
const WEIGHTS_MAX_AGE_DAYS = 7;

const MI5_SOURCE = "twse-mi5mins";
const MI_INDEX_SOURCE = "twse-mi-index";
const TAIFEX_SOURCE = "taifex-daily-report";
const WEIGHTS_NOTE = "估算，不是證交所公布的數字：貢獻點數 ≈ 加權指數昨收 × 權重 × 個股漲跌幅；權重是前一交易日「已發行普通股數 × 收盤價 ÷ 上市普通股總市值」（證交所 openapi），只取市值前 10 大。";
const FINAL_PENDING = {
  sectors: "收盤後的證交所 MI_INDEX 還沒取得，數字是盤中最後一筆。",
  futures: "收盤後的期交所日報還沒取得，數字是盤中最後一筆。",
  breadth: {
    twse: "收盤後的證交所 MI_INDEX 漲跌家數還沒取得，數字是盤中最後一輪 MIS 統計。",
    tpex: "收盤後的櫃買中心漲跌家數還沒取得，數字是盤中最後一輪 MIS 統計。",
  },
};
const TPEX_PREV5 = {
  source: null,
  status: "partial",
  days: [],
  reason: "櫃買中心沒有公開的每 5 秒累計成交統計（只有每日成交量值），上櫃無法做前 5 日同時間比較。",
};
const VALUE_REASON = {
  twse: "MIS 盤中沒有累計成交金額；收盤後由證交所 MI_5MINS 補上當日金額。",
  tpex: "MIS 沒有累計成交金額，櫃買中心也沒有對應的每 5 秒統計。",
};

const errText = (e) => String(e?.message || e).slice(0, 120);
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, { fetchImpl = fetch, headers = {}, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: controller.signal, headers: { accept: "application/json", "user-agent": BROWSER_UA, ...headers } });
    if (!res.ok) throw new Error(`http_${res.status}`);
    return { text: await res.text(), lastModified: res.headers.get("last-modified") };
  } catch (e) {
    throw controller.signal.aborted ? new Error("timeout") : e;
  } finally {
    clearTimeout(timer);
  }
}

// MIS 擋人時回 HTTP 200 的 HTML 安全頁，所以一律檢查是不是 JSON。
async function fetchJson(url, opts) {
  const { text, lastModified } = await fetchText(url, opts);
  try { return { json: JSON.parse(text), lastModified }; } catch { throw new Error("not_json"); }
}

async function readJson(env, key) {
  try {
    const raw = await env.health_kv.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

const writeDaily = (env, doc) => env.health_kv.put(DAILY_PREFIX + doc.day, JSON.stringify(doc), { expirationTtl: DAILY_TTL_SECONDS });

function shiftDay(day, delta) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + delta * 86400000).toISOString().slice(0, 10);
}

function isWeekend(day) {
  const w = new Date(`${day}T00:00:00Z`).getUTCDay();
  return w === 0 || w === 6;
}

// ── MIS：盤中每分鐘一次批次（大盤、櫃買、類股、權值股）＋ 台指期 ─────────

export const failedMinute = (error) => ({ twse: { error }, tpex: { error }, sectors: { error }, weights: { error }, futures: { error } });

/**
 * 每分鐘一次：getStockInfo 一個批次（45 個 channel）＋ futures_side.txt，兩者並行；之後再循序送漲跌家數的批次。
 * 權值股名單取自當天 market-daily 的 weights（08:00 算好），沒有就只抓指數。
 */
export async function fetchMarketMinute(env, today, { fetchImpl = fetch, now = () => new Date(), sleep = defaultSleep } = {}) {
  const startedAt = Date.now();
  const daily = env?.health_kv ? await readJson(env, DAILY_PREFIX + today) : null;
  const basis = daily?.day === today && daily.weights?.pool?.length ? daily.weights : null;
  const codes = basis ? basis.pool.slice(0, WEIGHT_TOP).map((p) => p.code) : [];
  const headers = { referer: MIS_REFERER };
  const [batch, futures] = await Promise.allSettled([
    fetchJson(MIS_URL(codes), { fetchImpl, headers }),
    fetchJson(MIS_FUTURES_URL, { fetchImpl, headers }),
  ]);
  const out = batch.status === "fulfilled"
    ? {
      ...parseMisIndices(batch.value.json, today),
      sectors: parseMisSectors(batch.value.json, today),
      weights: { basis, stocks: parseMisStocks(batch.value.json, today, codes) },
    }
    : failedMinute(errText(batch.reason));
  out.futures = futures.status === "fulfilled" ? parseMisFutures(futures.value.json, today) : { error: errText(futures.reason) };
  const breadthCodes = daily?.day === today ? daily.breadthCodes : null;
  out.breadth = await fetchBreadthMinute(breadthCodes, today, batch.status === "fulfilled" ? null : errText(batch.reason), { fetchImpl, now, sleep, startedAt });
  return out;
}

export function mergeMarket(prev, parsed, now) {
  const twse = mergeMarketMinute(prev?.twse, parsed?.twse, now);
  return {
    v: 1,
    twse,
    tpex: mergeMarketMinute(prev?.tpex, parsed?.tpex, now),
    sectors: mergeSectors(prev?.sectors, parsed?.sectors, now),
    weights: mergeWeights(prev?.weights, parsed?.weights, twse, now),
    futures: mergeFutures(prev?.futures, parsed?.futures, parsed?.twse, now),
    breadth: mergeBreadth(prev?.breadth, parsed?.breadth, now),
  };
}

// ── 漲跌家數：MIS 每批 100 檔，每分鐘最多 4 批，5 分鐘一輪 ─────────────

// MIS 連打約 6 次就回安全頁、約 10 分鐘才恢復，所以批次間隔開，也不在同一分鐘把 20 批打完。
// 盤中 cron 跑在 waitUntil 裡（約 30 秒內要寫完 KV），間隔不能用到 15 秒。
const BREADTH_GAP_MS = 2500;
const BREADTH_TIMEOUT_MS = 5000;
// 從這一分鐘開始抓算起，超過就不再送下一批，留時間給同一分鐘的 KV 寫入。
const BREADTH_BUDGET_MS = 14000;

async function fetchBreadthBatch(batch, today, fetchImpl, now) {
  try {
    const { text } = await fetchText(MIS_STOCKS_URL(batch.channels), { fetchImpl, headers: { referer: MIS_REFERER }, timeoutMs: BREADTH_TIMEOUT_MS });
    let json;
    try { json = JSON.parse(text); } catch { return { error: /安全性|SECURITY/i.test(text) ? BREADTH_BLOCKED : "not_json" }; }
    const counts = countBreadth(json, today);
    return counts.error ? counts : { ...counts, size: batch.channels.length, at: now().toISOString() };
  } catch (e) {
    return { error: errText(e) };
  }
}

/**
 * 這一分鐘該送的批次（最多 4 批），在每分鐘那一批 MIS 之後循序送出。
 * 那一批被擋（not_json）就記 intraday_source_blocked、其他失敗記 skipped:<原因>，都不送；途中被擋就停，剩下的記同一個原因。
 */
async function fetchBreadthMinute(codeLists, today, mainError, { fetchImpl, now, sleep, startedAt }) {
  const batches = breadthBatches(codeLists);
  if (!batches.length) return { reason: "codes_not_prepared" };
  const slot = breadthSlot(taipeiParts(now()).minuteOfDay, batches.length);
  if (!slot) return { idle: true };
  const batchCount = {};
  const expected = {};
  for (const market of Object.keys(BREADTH_MARKETS)) {
    batchCount[market] = batches.filter((b) => b.market === market).length;
    expected[market] = codeLists?.[market]?.codes?.length || 0;
  }
  let stop = mainError ? (mainError === "not_json" ? BREADTH_BLOCKED : `skipped:${mainError}`) : null;
  const results = {};
  for (const batch of batches.slice(slot.from, slot.to)) {
    if (!stop && Date.now() - startedAt > BREADTH_BUDGET_MS) stop = "time_budget";
    if (stop) { results[batch.key] = { error: stop }; continue; }
    await sleep(BREADTH_GAP_MS);
    results[batch.key] = await fetchBreadthBatch(batch, today, fetchImpl, now);
    if (results[batch.key].error === BREADTH_BLOCKED) stop = BREADTH_BLOCKED;
  }
  return { round: slot.round, last: slot.last, batchCount, expected, results };
}

// ── MI_5MINS：前 5 個交易日每分鐘累計 ───────────────────────────

async function fetchMi5(day, fetchImpl) {
  try {
    return parseMi5Rwd((await fetchJson(MI5_URL(day), { fetchImpl })).json);
  } catch (e) {
    return { error: errText(e) };
  }
}

/**
 * OpenAPI 版只有「最近一個完整交易日」且沒有日期欄位，只在它的 Last-Modified 介於
 * day 收盤與今天開盤之間時才當成 day 的資料（day 必須是今天之前最近的交易日）。
 */
async function fetchMi5OpenApi(day, now, fetchImpl) {
  try {
    const { json, lastModified } = await fetchJson(MI5_OPENAPI_URL, { fetchImpl });
    const lm = Date.parse(lastModified || "");
    const dayClose = Date.parse(`${day}T13:30:00+08:00`);
    const todayOpen = Date.parse(`${taipeiParts(now).day}T09:00:00+08:00`);
    if (!Number.isFinite(lm) || lm <= dayClose || lm >= todayOpen) return { error: "openapi_date_unverified" };
    return parseMi5OpenApi(json);
  } catch (e) {
    return { error: errText(e) };
  }
}

async function knownDaysFromKv(env, candidates) {
  const known = new Map();
  for (const day of candidates) {
    const doc = await readJson(env, DAILY_PREFIX + day);
    if (!doc) continue;
    const final = doc.final?.twse;
    if (final?.minutes?.length) known.set(day, final.minutes);
    for (const d of doc.prev5?.twse?.days || []) if (d?.minutes?.length && !known.has(d.day)) known.set(d.day, d.minutes);
    if (doc.prev5?.twse?.days?.length) break;
  }
  return known;
}

/**
 * 前 5 個交易日。先用 KV 裡昨天以前的 market-daily（前一天的 prev5 + 前一天收盤補的 final），
 * 缺的才打 MI_5MINS；遇到錯誤就停，不連續硬打。
 */
async function collectPrev5(env, today, existing, now, deps) {
  const fetchImpl = deps.fetchImpl || fetch;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const closedStatus = deps.marketClosedStatus || marketClosedStatus;
  const candidates = [];
  for (let i = 1; i <= MAX_LOOKBACK_DAYS; i++) {
    const day = shiftDay(today, -i);
    if (!isWeekend(day)) candidates.push(day);
  }
  const known = await knownDaysFromKv(env, candidates);
  for (const d of existing?.days || []) if (d?.minutes?.length) known.set(d.day, d.minutes);

  const days = [];
  let fetches = 0;
  let error = null;
  let tradingSeen = 0;
  for (const day of candidates) {
    if (days.length >= PREV_DAYS) break;
    if (known.has(day)) { days.push({ day, minutes: known.get(day) }); tradingSeen++; continue; }
    const cal = await closedStatus(day).catch(() => ({ closed: null }));
    if (cal?.closed === true) continue;
    if (fetches >= MAX_MI5_FETCHES) break;
    if (fetches) await sleep(TWSE_GAP_MS);
    fetches++;
    let got = await fetchMi5(day, fetchImpl);
    if (got.error && tradingSeen === 0) {
      const fallback = await fetchMi5OpenApi(day, now, fetchImpl);
      if (fallback.minutes) got = { ...fallback, source: "twse-mi5mins-openapi" };
    }
    if (got.noData) continue;
    if (got.error) { error = `${day} ${got.error}`; break; }
    days.push({ day, minutes: got.minutes, ...(got.source ? { source: got.source } : {}) });
    tradingSeen++;
  }
  const block = {
    source: MI5_SOURCE,
    fetchedAt: now.toISOString(),
    status: days.length >= PREV_DAYS ? "ok" : "partial",
    comparisonDays: days.length,
    days,
    ...(error ? { error } : {}),
  };
  return { block, fetches };
}

/** 每天第一次（08:00）：記今天的行事曆、算好前 5 日同時間。08:30 盤前排程只在不齊時再補。 */
export async function prepareMarketDaily(env, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  const p = taipeiParts(now);
  if (p.weekday === 0 || p.weekday === 6) return { ok: true, skipped: "weekend" };
  const closedStatus = deps.marketClosedStatus || marketClosedStatus;
  const cal = await closedStatus(p.day).catch(() => ({ closed: null, reason: null, source: null }));
  const existing = await readJson(env, DAILY_PREFIX + p.day);
  const doc = existing?.day === p.day ? existing : { v: 1, day: p.day };
  const calendarChanged = doc.calendar?.closed !== cal.closed;
  if (calendarChanged) doc.calendar = { closed: cal.closed, reason: cal.reason || null, source: cal.source || null, checkedAt: now.toISOString() };

  const prevTwse = doc.prev5?.twse;
  const needPrev5 = !(prevTwse?.comparisonDays >= PREV_DAYS);
  const needWeights = !doc.weights?.pool?.length;
  const needCodes = Object.keys(BREADTH_MARKETS).some((m) => !doc.breadthCodes?.[m]?.codes?.length);
  if (cal.closed === true || (!needPrev5 && !needWeights && !needCodes)) {
    if (calendarChanged) await writeDaily(env, doc);
    return { ok: true, skipped: cal.closed === true ? "holiday" : "already_prepared", wrote: calendarChanged };
  }
  let changed = calendarChanged;
  const result = { ok: true, comparisonDays: prevTwse?.comparisonDays || 0, fetches: 0, error: null };
  const fetchImpl = deps.fetchImpl || fetch;
  // STOCK_DAY_ALL 權重和上市代號清單共用同一次下載。
  const dayAll = needWeights || !doc.breadthCodes?.twse?.codes?.length
    ? fetchJson(DAY_ALL_URL, { fetchImpl, timeoutMs: WEIGHTS_TIMEOUT_MS }).catch((e) => ({ error: errText(e) }))
    : null;
  if (needWeights) {
    const w = await prepareWeights(p.day, now, fetchImpl, dayAll);
    result.weights = w.error ? { error: w.error } : { basisDay: w.basisDay, top: w.pool.slice(0, WEIGHT_TOP).map((x) => x.code) };
    if (!w.error) { doc.weights = w; changed = true; }
  }
  if (needCodes) {
    const codes = await prepareBreadthCodes(p.day, now, fetchImpl, dayAll, doc.breadthCodes);
    result.breadthCodes = codes.summary;
    if (codes.changed) { doc.breadthCodes = codes.value; changed = true; }
  }
  if (needPrev5) {
    const { block, fetches } = await collectPrev5(env, p.day, prevTwse, now, deps);
    Object.assign(result, { comparisonDays: block.comparisonDays, fetches, error: block.error || null });
    if (!prevTwse || block.comparisonDays > prevTwse.comparisonDays) { doc.prev5 = { twse: block, tpex: TPEX_PREV5 }; changed = true; }
    result.comparisonDays = doc.prev5.twse.comparisonDays;
  }
  if (changed) await writeDaily(env, doc);
  return { ...result, wrote: changed };
}

// ── 權值股權重：每天一次，跟前 5 日同一次寫入 ──────────────────

const WEIGHTS_TIMEOUT_MS = 15000;

async function prepareWeights(today, now, fetchImpl, dayAllTask) {
  try {
    const [shares, dayAll] = await Promise.all([fetchText(SHARES_URL, { fetchImpl, timeoutMs: WEIGHTS_TIMEOUT_MS }), dayAllTask]);
    if (dayAll.error) return { error: dayAll.error };
    const w = computeWeights(shares.text, dayAll.json);
    if (w.error) return w;
    if (!isRecentBasis(w.basisDay, today)) return { error: `stock_day_all_date:${w.basisDay}` };
    return { source: "twse-openapi", fetchedAt: now.toISOString(), status: "ok", ...w };
  } catch (e) {
    return { error: errText(e) };
  }
}

// openapi 只有最近一個交易日，08:00 應該是前一交易日；太舊（openapi 停更）就不用。
const isRecentBasis = (basisDay, today) => basisDay < today && basisDay >= shiftDay(today, -WEIGHTS_MAX_AGE_DAYS);

/** 漲跌家數用的普通股代號：上市取 STOCK_DAY_ALL（跟權重同一份），上櫃取櫃買市值排行。缺哪個市場才抓哪個。 */
async function prepareBreadthCodes(today, now, fetchImpl, dayAllTask, existing) {
  const value = { ...(existing || {}) };
  const summary = {};
  let changed = false;
  const sources = {
    twse: { source: "twse-openapi-stock-day-all", codeKey: "Code", load: () => dayAllTask },
    tpex: { source: "tpex-openapi-daily-market-value", codeKey: "SecuritiesCompanyCode", load: () => fetchJson(TPEX_CODES_URL, { fetchImpl, timeoutMs: WEIGHTS_TIMEOUT_MS }).catch((e) => ({ error: errText(e) })) },
  };
  for (const [market, src] of Object.entries(sources)) {
    if (value[market]?.codes?.length) continue;
    const got = await src.load();
    const list = got.error ? got : breadthCodesFrom(got.json, src.codeKey);
    if (!list.error && !isRecentBasis(list.basisDay, today)) list.error = `codes_date:${list.basisDay}`;
    if (list.error) { summary[market] = { error: list.error }; continue; }
    value[market] = { source: src.source, basisDay: list.basisDay, fetchedAt: now.toISOString(), codes: list.codes };
    summary[market] = { basisDay: list.basisDay, count: list.codes.length };
    changed = true;
  }
  return { value, summary, changed };
}

/** 盤前 08:30–08:59：前 5 日還不齊時每 10 分鐘補一次（只打 MI_5MINS）。 */
export async function runPreOpen(env, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  if (taipeiParts(now).minuteOfDay % PRE_OPEN_RETRY_EVERY !== 0) return { ok: true, skipped: "not_retry_minute" };
  return prepareMarketDaily(env, { ...deps, now: () => now });
}

async function fetchMiIndex(day, fetchImpl) {
  try {
    return parseMiIndexSectors((await fetchJson(MI_INDEX_URL(day), { fetchImpl })).json, day);
  } catch (e) {
    return { error: errText(e) };
  }
}

async function fetchTaifexClose(day, fetchImpl) {
  try {
    const near = regularCloseOf(await fetchTaifexReport(day.replace(/-/g, "/"), 0, fetchImpl));
    return near || { noData: true };
  } catch (e) {
    return { error: errText(e) };
  }
}

/**
 * 收盤後（14:00 與 15:00–19:30 每 30 分）：當日 MI_5MINS 還沒拿到就再試，拿到就寫一次，
 * 類股（MI_INDEX）、台指期（期交所日報）與漲跌家數（MI_INDEX MS、櫃買 highlight）收盤值跟著同一次寫。
 * MI_5MINS 到 19:30 都沒有時，最後一次把拿得到的寫進去。寫過就不再寫，一天最多一次。
 */
export async function fillMarketClose(env, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  const p = taipeiParts(now);
  if (p.weekday === 0 || p.weekday === 6) return { ok: true, skipped: "weekend" };
  if (p.minuteOfDay < CLOSE_MINUTE) return { ok: true, skipped: "before_close" };
  const existing = await readJson(env, DAILY_PREFIX + p.day);
  const doc = existing?.day === p.day ? existing : { v: 1, day: p.day };
  if (doc.final?.twse?.minutes?.length) return { ok: true, skipped: "already_filled" };
  if (doc.calendar?.closed === true) return { ok: true, skipped: "holiday" };
  const fetchImpl = deps.fetchImpl || fetch;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const got = await fetchMi5(p.day, fetchImpl);
  if (!got.minutes && p.minuteOfDay < LAST_EVENING_MINUTE) return got.noData ? { ok: true, skipped: "not_published_yet" } : { ok: false, error: got.error };

  const fetchedAt = now.toISOString();
  const final = { ...(doc.final || {}) };
  const result = { ok: true, filled: p.day };
  if (got.minutes) {
    const last = got.minutes[got.minutes.length - 1];
    final.twse = {
      source: MI5_SOURCE,
      asOf: new Date(`${p.day}T${last[0]}:00+08:00`).toISOString(),
      fetchedAt,
      status: "ok",
      cumLots: last[1],
      cumTrades: last[2],
      cumValueMillion: last[3],
      minutes: got.minutes,
    };
    result.cumValueMillion = last[3];
  }
  if (!final.sectors) {
    await sleep(TWSE_GAP_MS);
    const sectors = await fetchMiIndex(p.day, fetchImpl);
    if (sectors.items) final.sectors = { source: MI_INDEX_SOURCE, asOf: new Date(`${p.day}T13:30:00+08:00`).toISOString(), fetchedAt, status: "ok", items: sectors.items };
    else result.sectorsError = sectors.error || "not_published_yet";
  }
  if (!final.futures) {
    const tx = await fetchTaifexClose(p.day, fetchImpl);
    if (tx.price) {
      final.futures = {
        source: TAIFEX_SOURCE,
        asOf: new Date(`${p.day}T13:45:00+08:00`).toISOString(),
        fetchedAt,
        status: "ok",
        contractMonth: `${tx.expiry.slice(0, 4)}-${tx.expiry.slice(4)}`,
        price: tx.price,
        change: tx.change,
        changePct: tx.changePct,
        open: tx.open,
        high: tx.high,
        low: tx.low,
      };
    } else result.futuresError = tx.error || "not_published_yet";
  }
  const breadth = await fetchBreadthClose(p.day, final.breadth, { fetchImpl, sleep, fetchedAt });
  if (breadth.changed) final.breadth = breadth.value;
  if (breadth.errors) result.breadthErrors = breadth.errors;
  if (!Object.keys(final).some((k) => final[k] !== doc.final?.[k])) return { ...result, filled: null, wrote: false };
  doc.final = final;
  await writeDaily(env, doc);
  return { ...result, wrote: true };
}

/** 收盤漲跌家數：上市 MI_INDEX MS（www.twse.com.tw，前面已有請求所以先間隔），上櫃 highlight。缺哪個才抓哪個。 */
async function fetchBreadthClose(day, existing, { fetchImpl, sleep, fetchedAt }) {
  const value = { ...(existing || {}) };
  const errors = {};
  let changed = false;
  const asOf = new Date(`${day}T13:30:00+08:00`).toISOString();
  const sources = {
    twse: { source: "twse-mi-index-ms", url: MS_URL(day), parse: parseTwseBreadthClose, gap: TWSE_GAP_MS },
    tpex: { source: "tpex-highlight", url: TPEX_HIGHLIGHT_URL(day), parse: parseTpexBreadthClose, gap: 0 },
  };
  for (const [market, src] of Object.entries(sources)) {
    if (value[market]) continue;
    if (src.gap) await sleep(src.gap);
    let got;
    try { got = src.parse((await fetchJson(src.url, { fetchImpl })).json, day); } catch (e) { got = { error: errText(e) }; }
    if (got.error || got.noData) { errors[market] = got.error || "not_published_yet"; continue; }
    value[market] = { source: src.source, asOf, fetchedAt, status: "ok", ...got };
    changed = true;
  }
  return { value, changed, errors: Object.keys(errors).length ? errors : null };
}

// ── 讀取（MCP 工具；只讀 KV）──────────────────────────────────

function holidayFromDaily(daily, day) {
  if (daily?.day !== day || !daily.calendar) return { closed: null, reason: null, source: null };
  return daily.calendar;
}

async function latestIntradayMarket(env, today) {
  // intraday:<day> 只留 36 小時；往回找幾天，週末或連假後也拿得到最後一個交易日。
  for (let i = 0; i < 5; i++) {
    const day = shiftDay(today, -i);
    const doc = await readJson(env, INTRADAY_PREFIX + day);
    if (doc?.market && (doc.market.twse || doc.market.tpex)) return { day, market: doc.market };
  }
  return null;
}

function combineStatus(base, comparisonDays) {
  if (base === "stale" || base === "suspect") return base;
  return comparisonDays < PREV_DAYS ? "partial" : base;
}

function comparisonReason(marketKey, prev, days) {
  if (marketKey === "tpex") return TPEX_PREV5.reason;
  if (!prev) return "前 5 日同時間資料還沒準備好（每天 08:00 由排程向證交所 MI_5MINS 取得）。";
  if (days < PREV_DAYS) return `前 5 日同時間只有 ${days} 天可比${prev.error ? `（${prev.error}）` : ""}。`;
  return null;
}

function turnoverSummary(marketKey, block, day, daily, state, now) {
  const base = day === state.today ? freshness(block, state, now) : "closed";
  const final = daily?.day === day ? daily.final?.[marketKey] : null;
  const last = block?.turnover?.[block.turnover.length - 1] || null;
  const cum = final
    ? { source: final.source, asOf: final.asOf, fetchedAt: final.fetchedAt, label: final.minutes[final.minutes.length - 1][0], lots: final.cumLots, trades: final.cumTrades, value: final.cumValueMillion }
    : last
      ? { source: block.source, asOf: block.asOf, fetchedAt: block.fetchedAt, label: last[0], lots: last[1], trades: last[2], value: null }
      : null;
  if (!cum) return null;
  const prev = marketKey === "twse" && daily?.day === day ? daily.prev5?.twse : null;
  const cmp = turnoverComparison(cum.lots, cum.label, prev?.days || []);
  const out = {
    source: cum.source,
    asOf: cum.asOf,
    fetchedAt: cum.fetchedAt,
    status: combineStatus(base, cmp.comparisonDays),
    cumLots: cum.lots,
    cumTrades: cum.trades,
    cumValueMillion: cum.value,
    valueUnavailableReason: cum.value == null ? VALUE_REASON[marketKey] : null,
    comparisonMinute: cum.label,
    ...cmp,
  };
  out.comparisonReason = comparisonReason(marketKey, prev, cmp.comparisonDays);
  return out;
}

function indexBlock(marketKey, block, day, daily, state, now) {
  if (!block) {
    return { source: null, asOf: null, fetchedAt: null, status: state.session === "open" ? "stale" : "closed", day: null, reason: "no_cached_data", turnover: null };
  }
  const status = day === state.today ? freshness(block, state, now) : "closed";
  return {
    source: block.source,
    asOf: block.asOf || null,
    fetchedAt: block.fetchedAt || null,
    status,
    ...(block.error ? { error: block.error } : {}),
    day,
    price: block.price ?? null,
    prevClose: block.prevClose ?? null,
    change: block.change ?? null,
    changePct: block.changePct ?? null,
    open: block.open ?? null,
    high: block.high ?? null,
    low: block.low ?? null,
    turnover: turnoverSummary(marketKey, block, day, daily, state, now),
  };
}

function sessionStatus(block, day, state, now) {
  return day === state.today ? freshness(block, state, now) : "closed";
}

function missingBlock(state, extra = {}) {
  return { source: null, asOf: null, fetchedAt: null, status: state.session === "open" ? "stale" : "closed", day: null, reason: "no_cached_data", ...extra };
}

const blockMeta = (block, status) => ({
  source: block.source,
  asOf: block.asOf || null,
  fetchedAt: block.fetchedAt || null,
  status,
  ...(block.error ? { error: block.error } : {}),
});

/** 盤中用 MIS；收盤後有 MI_INDEX 就換成官方收盤值，沒有就標 partial 並說明。 */
function sectorsBlock(block, day, daily, state, now) {
  const final = daily?.day === day ? daily.final?.sectors : null;
  const items = (block?.items || []).map(({ asOf, ...it }) => it);
  if (!items.length && !final) return missingBlock(state, { items: [] });
  const status = items.length ? sessionStatus(block, day, state, now) : "closed";
  if (status !== "closed") return { ...blockMeta(block, status), day, items };
  if (!final) return { ...blockMeta(block, "partial"), day, finalized: false, finalReason: FINAL_PENDING.sectors, items };
  const official = items.length
    ? items.map((it) => (final.items[it.name] ? { ...it, price: final.items[it.name].close, change: final.items[it.name].change, changePct: final.items[it.name].changePct } : it))
    : Object.entries(final.items).map(([name, f]) => ({ code: null, name, price: f.close, prevClose: null, change: f.change, changePct: f.changePct, open: null, high: null, low: null }));
  return { ...blockMeta(final, "closed"), day, finalized: true, items: official };
}

function weightsBlock(block, day, state, now) {
  const base = { method: "estimate", note: WEIGHTS_NOTE };
  if (!block) return missingBlock(state, { ...base, items: [] });
  if (!block.items?.length) {
    return {
      ...blockMeta(block, state.session === "open" && day === state.today ? (block.error ? "stale" : "partial") : "closed"),
      ...base, day, items: [],
      reason: block.reason === "weights_not_prepared" ? "今天的權重還沒算好（每天 08:00 由排程向證交所 openapi 取得）。" : "no_cached_data",
    };
  }
  const fresh = sessionStatus(block, day, state, now);
  const { source, asOf, fetchedAt, status, error, method, ...fields } = block;
  return { ...blockMeta(block, fresh === "ok" && status === "partial" ? "partial" : fresh), ...base, day, ...fields };
}

function futuresBlock(block, day, daily, state, now, twse) {
  const final = daily?.day === day ? daily.final?.futures : null;
  if (!block?.price && !final) return missingBlock(state);
  const contractMonth = block?.contractMonth || final?.contractMonth || null;
  const [y, m] = (contractMonth || "").split("-").map(Number);
  const settlementDate = y && m ? settlementDateOf(y, m) : null;
  const contract = { contract: block?.contract ?? null, name: block?.name ?? null, contractMonth, settlementDate, settlementDay: settlementDate ? day === settlementDate : null };
  const status = block?.price ? sessionStatus(block, day, state, now) : "closed";
  const live = block?.price
    ? {
      price: block.price, prevSettle: block.prevSettle ?? null, change: block.change ?? null, changePct: block.changePct ?? null,
      high: block.high ?? null, low: block.low ?? null, indexPrice: block.indexPrice ?? null, indexAsOf: block.indexAsOf ?? null,
      basis: block.basis ?? null, basisPct: block.basisPct ?? null,
    }
    : null;
  if (status !== "closed") return { ...blockMeta(block, status), day, ...contract, ...live };
  if (!final) return { ...blockMeta(block, "partial"), day, ...contract, finalized: false, finalReason: FINAL_PENDING.futures, ...live };
  const indexPrice = twse?.price ?? null;
  return {
    ...blockMeta(final, "closed"),
    day,
    ...contract,
    finalized: true,
    price: final.price,
    prevSettle: block?.prevSettle ?? null,
    change: final.change,
    changePct: final.changePct,
    open: final.open,
    high: final.high,
    low: final.low,
    indexPrice,
    ...basisOf(final.price, indexPrice),
    basisNote: "收盤基差：期貨一般時段收盤（13:45）− 加權指數收盤（13:30）。",
  };
}

// 一輪 5 分鐘；連兩輪沒更新才算 stale。
const BREADTH_STALE_AFTER_MS = 12 * 60 * 1000;
const BREADTH_NOTE = "盤中是 MIS 個股報價分批統計（普通股：4 位數代號，上市約 11 批、上櫃約 9 批，每 5 分鐘一輪），windowStart～windowEnd 是這一輪最早與最晚的批次時間；漲停／跌停以 MIS 的漲跌停價判斷，也算在上漲／下跌裡。收盤後換成證交所 MI_INDEX 與櫃買中心公布的家數（finalized true）。";

function breadthMarket(market, block, day, daily, state, now) {
  const final = daily?.day === day ? daily.final?.breadth?.[market] : null;
  const live = block?.[market] || null;
  const open = state.session === "open" && day === state.today;
  if (open && live) {
    const old = now.getTime() - Date.parse(live.fetchedAt || "") > BREADTH_STALE_AFTER_MS;
    return { ...live, status: live.status !== "unavailable" && old ? "stale" : live.status, day };
  }
  if (!open && final) return { ...final, status: "closed", day, expected: live?.expected ?? null, finalized: true };
  if (!open && live?.status && live.status !== "unavailable") return { ...live, status: "partial", day, finalized: false, finalReason: FINAL_PENDING.breadth[market] };
  return {
    source: block?.source ?? null,
    asOf: null,
    fetchedAt: live?.fetchedAt ?? block?.fetchedAt ?? null,
    status: open ? "unavailable" : "closed",
    day,
    reason: live?.reason || block?.reason || (block ? "first_round_in_progress" : "no_cached_data"),
    ...(live?.failedBatches ? { failedBatches: live.failedBatches } : {}),
  };
}

function breadthBlock(block, day, daily, state, now) {
  return {
    twse: breadthMarket("twse", block, day, daily, state, now),
    tpex: breadthMarket("tpex", block, day, daily, state, now),
    note: BREADTH_NOTE,
  };
}

async function readContext(env, now) {
  const today = taipeiParts(now).day;
  const todayDaily = await readJson(env, DAILY_PREFIX + today);
  const state = marketState(now, holidayFromDaily(todayDaily, today));
  const latest = await latestIntradayMarket(env, today);
  const day = latest?.day || null;
  const daily = day === today ? todayDaily : day ? await readJson(env, DAILY_PREFIX + day) : null;
  return { state, latest, day, daily, todayDaily };
}

function stateBlock(state, daily) {
  const calendar = daily?.calendar || null;
  return {
    ...state,
    source: calendar?.source ? `calendar-${calendar.source}` : "calendar",
    asOf: calendar?.checkedAt || null,
    fetchedAt: state.asOf,
    status: state.session === "unknown" ? "partial" : "ok",
  };
}

export async function readMarketSnapshot(env, args = {}, now = new Date()) {
  if (!env?.health_kv) return { ok: false, error: "沒有 KV 綁定，無法讀取市場快取" };
  const asked = Array.isArray(args.sections) && args.sections.length ? args.sections.map(String) : SNAPSHOT_SECTIONS;
  const sections = asked.filter((s) => SNAPSHOT_SECTIONS.includes(s));
  const unsupported = asked.filter((s) => !SNAPSHOT_SECTIONS.includes(s));
  const { state, latest, day, daily, todayDaily } = await readContext(env, now);
  const out = { ok: true, generatedAt: now.toISOString(), sections };
  if (sections.includes("state")) out.state = stateBlock(state, todayDaily);
  if (sections.includes("index")) {
    out.index = {
      twse: indexBlock("twse", latest?.market?.twse, day, daily, state, now),
      tpex: indexBlock("tpex", latest?.market?.tpex, day, daily, state, now),
    };
  }
  if (sections.includes("sectors")) out.sectors = sectorsBlock(latest?.market?.sectors, day, daily, state, now);
  if (sections.includes("weights")) out.weights = weightsBlock(latest?.market?.weights, day, state, now);
  if (sections.includes("futures")) out.futures = futuresBlock(latest?.market?.futures, day, daily, state, now, latest?.market?.twse);
  if (sections.includes("breadth")) out.breadth = breadthBlock(latest?.market?.breadth, day, daily, state, now);
  if (unsupported.length) out.unsupportedSections = unsupported;
  return out;
}

/** 給既有工具的 index 物件用：上市成交量摘要，沒有就 { turnover: null, reason }。 */
export async function readTaiexTurnover(env, now = new Date()) {
  if (!env?.health_kv) return { turnover: null, reason: "no_kv" };
  try {
    const { state, latest, day, daily } = await readContext(env, now);
    const block = latest?.market?.twse;
    const turnover = block ? turnoverSummary("twse", block, day, daily, state, now) : null;
    return turnover ? { turnover, reason: null } : { turnover: null, reason: "no_cached_turnover" };
  } catch (e) {
    return { turnover: null, reason: `turnover_read_failed: ${errText(e)}` };
  }
}

export const TURNOVER_INTERVALS = [1, 5];
const SERIES_COLUMNS = ["time", "cumLots", "cumTrades", "prev5AvgLots", "volumeRatio"];

export async function readIndexTurnover(env, args = {}, now = new Date()) {
  if (!env?.health_kv) return { ok: false, error: "沒有 KV 綁定，無法讀取市場快取" };
  const interval = Number(args.interval ?? 1);
  if (!TURNOVER_INTERVALS.includes(interval)) return { ok: false, error: "interval 只能是 1 或 5（分鐘）" };
  const market = args.market == null ? "twse" : String(args.market);
  if (!["twse", "tpex"].includes(market)) return { ok: false, error: "market 只能是 twse 或 tpex" };
  const today = taipeiParts(now).day;
  const day = typeof args.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.date) ? args.date : today;

  const todayDaily = await readJson(env, DAILY_PREFIX + today);
  const state = marketState(now, holidayFromDaily(todayDaily, today));
  const daily = day === today ? todayDaily : await readJson(env, DAILY_PREFIX + day);
  const block = (await readJson(env, INTRADAY_PREFIX + day))?.market?.[market] || null;
  const final = daily?.day === day ? daily.final?.[market] : null;

  let rows = block?.turnover?.length ? block.turnover : null;
  let source = block?.source || null;
  if (!rows && final?.minutes?.length) {
    rows = final.minutes.map(([t, lots, trades]) => [t, lots, trades]);
    source = final.source;
  }
  if (!rows) {
    return {
      ok: true,
      found: false,
      day,
      market,
      reason: day === today
        ? "今天還沒有盤中成交量紀錄（可能尚未開盤、休市，或排程還沒寫入）。"
        : "這一天沒有成交量紀錄（盤中序列只留約 36 小時；上市收盤後的 MI_5MINS 約留 10 天）。",
    };
  }

  const prevDays = market === "twse" && daily?.day === day ? daily.prev5?.twse?.days || [] : [];
  const series = rows
    .filter((r, i) => interval === 1 || i === rows.length - 1 || (labelToMinute(r[0]) - 9 * 60) % interval === 0)
    .map(([t, lots, trades]) => {
      const same = prevDays.map((d) => rowAt(d.minutes, t)?.[1]).filter((x) => x > 0);
      const avg = same.length ? Math.round(same.reduce((s, x) => s + x, 0) / same.length) : null;
      return [t, lots, trades, avg, avg ? Math.round((lots / avg) * 100) / 100 : null];
    });
  const last = rows[rows.length - 1];
  const cmp = turnoverComparison(last[1], last[0], prevDays);
  const base = day === today && block ? freshness(block, state, now) : "closed";
  return {
    ok: true,
    found: true,
    day,
    market,
    interval,
    source,
    asOf: block?.asOf || final?.asOf || null,
    fetchedAt: block?.fetchedAt || final?.fetchedAt || null,
    status: combineStatus(base, cmp.comparisonDays),
    columns: SERIES_COLUMNS,
    series,
    prev5: prevDays.map((d) => {
      const full = d.minutes[d.minutes.length - 1];
      return { day: d.day, fullDayLots: full?.[1] ?? null, fullDayValueMillion: full?.[3] ?? null };
    }),
    comparisonDays: cmp.comparisonDays,
    volumeRatio: cmp.volumeRatio,
    projectedLots: cmp.projectedLots,
    close: final ? { source: final.source, asOf: final.asOf, cumLots: final.cumLots, cumTrades: final.cumTrades, cumValueMillion: final.cumValueMillion } : null,
    comparisonReason: comparisonReason(market, market === "twse" && daily?.day === day ? daily.prev5?.twse : null, cmp.comparisonDays),
    note: "time 是累計到該分鐘為止；lots 單位是張（交易單位），金額單位百萬元。盤中 MIS 沒有成交金額。資料只供個人使用，不得轉散布。",
  };
}
