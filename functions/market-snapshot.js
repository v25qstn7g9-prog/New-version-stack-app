/**
 * functions/market-snapshot.js — 大盤快照：排程寫 KV、MCP 工具只讀 KV。
 *
 * KV（health_kv）：
 *   intraday:<day>.market   盤中每分鐘那一次寫入裡順便帶（不增加寫入次數）：
 *                           { v, twse, tpex, sectors, weights, futures, breadth }
 *                           twse／tpex 含指數欄位與 turnover [[HH:MM, 張, 筆], ...]
 *                           breadth 是漲跌家數：每批最近一次的家數＋每 5 分鐘一輪的加總
 *   market-daily:<day>      { v, day, calendar, prev5:{ twse, tpex }, weights, breadthCodes:{ twse, tpex }, preOpen:{ twse, tpex, slot },
 *                             final:{ twse, sectors, futures, breadth:{ twse, tpex } } }
 *                           寫入次數（一天）：
 *                           - 08:00 準備（行事曆＋前 5 日＋權重＋漲跌家數代號清單）1 次；08:00 沒跑到時由第一個盤中排程補 1 次
 *                           - 08:30–08:59 盤前：MIS 每分鐘打，但每 5 分鐘一格最多寫 1 次（≤6 次），
 *                             前 5 日、權重或代號清單不齊時的補抓也併在這幾次裡，不會單獨為它們寫
 *                           - 盤中只有在行事曆仍未知或前 5 日仍不齊時，每 10 分鐘補一次，有進展才寫
 *                           - 收盤後 MI_5MINS、MI_INDEX、期交所日報、上市／上櫃漲跌家數各自重試；某次有新來源成功就寫，
 *                             已寫進 final 的來源不再抓，所以每個來源最多帶出 1 次寫入（≤5 次），同一次成功的合併寫
 *                           正常一天 8–9 次（1＋6＋1～2）；休市平日 1 次。
 *
 * 資料只供個人使用，不轉散布。
 */
import { marketClosedStatus } from "./market-calendar.js";
import { fetchReport as fetchTaifexReport, regularCloseOf } from "./taifex-tx.js";
import {
  taipeiParts, labelToMinute, minuteToLabel, marketState, freshness, isLiveSession, parseMisIndices, parsePreOpenMis,
  mergeMarketMinute, parseMi5Rwd, parseMi5OpenApi, minuteLookup, turnoverComparison, MIS_CHANNELS,
  SECTOR_CODES, parseMisSectors, mergeSectors, parseMiIndexSectors,
  computeWeights, parseMisStocks, mergeWeights, WEIGHT_TOP,
  parseMisFutures, mergeFutures, basisOf, settlementDateOf, contractCodeOf,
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
// 春節最長約連休 9 個平日，往回 31 個曆日才湊得到 5 個交易日；真正的終止條件是湊滿 5 天或打滿 MAX_MI5_FETCHES。
const MAX_LOOKBACK_DAYS = 31;
// market-daily 只留 10 天，更早的不用去 KV 找。
const KV_LOOKBACK_DAYS = 10;
// 一份全日 5 秒報表的 JSON.parse＋解析約 1–2ms CPU；08:00 那次還要跑健康檢查，
// 每次排程最多抓 2 份，冷啟動的 5 天分攤到 08:00 與盤前 08:30／08:40 補齊。
const MI5_FETCHES_PER_RUN = 2;
// 證交所 rwd 短時間連打會被暫時封鎖 IP，循序且間隔送出。
const TWSE_GAP_MS = 2500;
const FETCH_TIMEOUT_MS = 8000;
const CLOSE_MINUTE = 13 * 60 + 30;
const PREP_RETRY_EVERY = 10;
const PRE_OPEN_WRITE_EVERY = 5;
// 盤前每 5 分鐘才寫一次，讀取端要放寬到兩格多才算 stale。
const PRE_OPEN_STALE_MS = 7 * 60 * 1000;

const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const misUrl = (channels) => `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${channels.join("|")}&json=1&delay=0`;
const MIS_PRE_OPEN_URL = misUrl([MIS_CHANNELS.twse, MIS_CHANNELS.tpex]);
const MIS_INDEX_CHANNELS = [MIS_CHANNELS.twse, MIS_CHANNELS.tpex, ...SECTOR_CODES.map((c) => `tse_${c}.tw`)];
const MIS_URL = (stockCodes = []) => misUrl([...MIS_INDEX_CHANNELS, ...stockCodes.map((c) => `tse_${c}.tw`)]);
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
const WEIGHTS_TIMEOUT_MS = 15000;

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
  const startedAt = now().getTime();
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

/** 盤前只要 t00／o00 的試撮值。 */
export async function fetchPreOpenMis(today, { fetchImpl = fetch } = {}) {
  try {
    const { json } = await fetchJson(MIS_PRE_OPEN_URL, { fetchImpl, headers: { referer: MIS_REFERER } });
    return parsePreOpenMis(json, today);
  } catch (e) {
    const error = errText(e);
    return { twse: { error }, tpex: { error } };
  }
}

/** 權值股與基差都用「這一分鐘併好的大盤」：status 不是 ok 時它們不拿舊指數重算。 */
export function mergeMarket(prev, parsed, now) {
  const twse = mergeMarketMinute(prev?.twse, parsed?.twse, now);
  return {
    v: 1,
    twse,
    tpex: mergeMarketMinute(prev?.tpex, parsed?.tpex, now),
    sectors: mergeSectors(prev?.sectors, parsed?.sectors, now),
    weights: mergeWeights(prev?.weights, parsed?.weights, twse, now),
    futures: mergeFutures(prev?.futures, parsed?.futures, twse, now),
    breadth: mergeBreadth(prev?.breadth, parsed?.breadth, now),
  };
}

// ── 漲跌家數：MIS 每批 100 檔，每分鐘最多 4 批，5 分鐘一輪 ─────────────

// MIS 連打約 6 次就回安全頁、約 10 分鐘才恢復，所以批次間隔開，也不在同一分鐘把 20 批打完。
// 每分鐘的 cron 約 30 秒內要寫完 KV，間隔不能用到 15 秒。
const BREADTH_GAP_MS = 2500;
const BREADTH_TIMEOUT_MS = 5000;
// 下一批（間隔＋最長逾時）在這一分鐘開始抓算起 24 秒內收得完才送，剩下的時間給 KV 讀寫。
// 一般情況（主批 3 秒、每批 1.5 秒）4 批約 19 秒抓完。
const BREADTH_DEADLINE_MS = 24000;

async function fetchBreadthBatch(batch, today, fetchImpl, now) {
  try {
    const { text } = await fetchText(misUrl(batch.channels), { fetchImpl, headers: { referer: MIS_REFERER }, timeoutMs: BREADTH_TIMEOUT_MS });
    let json;
    try { json = JSON.parse(text); } catch { return { error: /安全性|SECURITY/i.test(text) ? BREADTH_BLOCKED : "not_json" }; }
    const counts = countBreadth(json, today, batch.codes);
    return counts.error ? counts : { ...counts, size: batch.codes.length, fetchedAt: now().toISOString() };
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
    if (!stop && now().getTime() - startedAt + BREADTH_GAP_MS + BREADTH_TIMEOUT_MS > BREADTH_DEADLINE_MS) stop = "time_budget";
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
  const kvFloor = shiftDay(today, -KV_LOOKBACK_DAYS);
  const known = await knownDaysFromKv(env, candidates.filter((d) => d >= kvFloor));
  for (const d of existing?.days || []) if (d?.minutes?.length) known.set(d.day, d.minutes);

  const days = [];
  // 行事曆確認開市、MI_5MINS 卻沒有資料的日子：留缺口、降 comparisonDays，不往前拿第六天補。
  const missingDays = [];
  // 同一天稍早已確認沒資料的不再重打，免得每次都吃掉抓取額度。
  const knownMissing = new Set(existing?.missingDays || []);
  let fetches = 0;
  let error = null;
  let tradingSeen = 0;
  for (const day of candidates) {
    if (days.length + missingDays.length >= PREV_DAYS) break;
    if (known.has(day)) { days.push({ day, minutes: known.get(day) }); tradingSeen++; continue; }
    if (knownMissing.has(day)) { missingDays.push(day); tradingSeen++; continue; }
    const cal = await closedStatus(day).catch(() => ({ closed: null }));
    if (cal?.closed === true) continue;
    if (fetches >= MI5_FETCHES_PER_RUN) break;
    if (fetches) await sleep(TWSE_GAP_MS);
    fetches++;
    let got = await fetchMi5(day, fetchImpl);
    if (got.error && tradingSeen === 0) {
      const fallback = await fetchMi5OpenApi(day, now, fetchImpl);
      if (fallback.minutes) got = { ...fallback, source: "twse-mi5mins-openapi" };
    }
    if (got.noData) {
      if (cal?.closed === false) { missingDays.push(day); tradingSeen++; }
      continue;
    }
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
    ...(missingDays.length ? { missingDays } : {}),
    ...(error ? { error } : {}),
  };
  return { block, fetches };
}

async function readDaily(env, day) {
  const doc = await readJson(env, DAILY_PREFIX + day);
  return doc?.day === day ? doc : { v: 1, day };
}

/**
 * openapi 只有最近一個交易日，08:00 應該是前一交易日。basisDay 到今天之間只要有一天行事曆確定開盤，
 * 就是 openapi 停更；行事曆查不到的日子不當成開盤，連假（春節九天）後才不會誤拒。
 */
async function openapiBasisError(basisDay, today, closedStatus, label = "stock_day_all_date") {
  if (!(basisDay < today) || basisDay < shiftDay(today, -MAX_LOOKBACK_DAYS)) return `${label}:${basisDay}`;
  for (let day = shiftDay(basisDay, 1); day < today; day = shiftDay(day, 1)) {
    if (isWeekend(day)) continue;
    const cal = await closedStatus(day).catch(() => ({ closed: null }));
    if (cal?.closed === false) return `${label}:${basisDay}`;
  }
  return null;
}

async function prepareWeights(today, now, fetchImpl, closedStatus, dayAllTask) {
  try {
    const [shares, dayAll] = await Promise.all([fetchText(SHARES_URL, { fetchImpl, timeoutMs: WEIGHTS_TIMEOUT_MS }), dayAllTask]);
    if (dayAll.error) return { error: dayAll.error };
    const w = computeWeights(shares.text, dayAll.json);
    if (w.error) return w;
    const dateError = await openapiBasisError(w.basisDay, today, closedStatus);
    if (dateError) return { error: dateError };
    return { source: "twse-openapi", fetchedAt: now.toISOString(), status: "ok", ...w };
  } catch (e) {
    return { error: errText(e) };
  }
}

/** 漲跌家數用的普通股代號：上市取 STOCK_DAY_ALL（跟權重同一份），上櫃取櫃買市值排行。缺哪個市場才抓哪個。 */
async function prepareBreadthCodes(today, now, fetchImpl, closedStatus, dayAllTask, existing) {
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
    if (!list.error) list.error = await openapiBasisError(list.basisDay, today, closedStatus, "codes_date");
    if (list.error) { summary[market] = { error: list.error }; continue; }
    value[market] = { source: src.source, basisDay: list.basisDay, fetchedAt: now.toISOString(), codes: list.codes };
    summary[market] = { basisDay: list.basisDay, count: list.codes.length };
    changed = true;
  }
  return { value, summary, changed };
}

/**
 * 記今天的行事曆、補齊權重、漲跌家數代號清單與前 5 日同時間；只改 doc，回傳要不要寫。
 * 權重與代號清單補到了不算 changed：它們只搭行事曆／前 5 日／盤前試撮本來就要的那次寫入，不單獨多寫。
 */
async function prepareDoc(env, doc, p, now, deps) {
  const closedStatus = deps.marketClosedStatus || marketClosedStatus;
  const cal = await closedStatus(p.day).catch(() => ({ closed: null, reason: null, source: null }));
  // 行事曆這次抓不到（null）時不蓋掉已知的結果，也省一次寫入。
  const calendarChanged = doc.calendar?.closed !== cal.closed && (cal.closed != null || !doc.calendar);
  if (calendarChanged) doc.calendar = { closed: cal.closed, reason: cal.reason || null, source: cal.source || null, checkedAt: now.toISOString() };
  if (cal.closed === true) return { changed: calendarChanged, skipped: "holiday" };

  const info = {};
  const fetchImpl = deps.fetchImpl || fetch;
  const needWeights = !doc.weights?.pool?.length;
  const needCodes = Object.keys(BREADTH_MARKETS).some((m) => !doc.breadthCodes?.[m]?.codes?.length);
  // STOCK_DAY_ALL 權重和上市代號清單共用同一次下載。
  const dayAll = needWeights || !doc.breadthCodes?.twse?.codes?.length
    ? fetchJson(DAY_ALL_URL, { fetchImpl, timeoutMs: WEIGHTS_TIMEOUT_MS }).catch((e) => ({ error: errText(e) }))
    : null;
  if (needWeights) {
    const w = await prepareWeights(p.day, now, fetchImpl, closedStatus, dayAll);
    info.weights = w.error ? { error: w.error } : { basisDay: w.basisDay, top: w.pool.slice(0, WEIGHT_TOP).map((x) => x.code) };
    if (!w.error) doc.weights = w;
  }
  if (needCodes) {
    const codes = await prepareBreadthCodes(p.day, now, fetchImpl, closedStatus, dayAll, doc.breadthCodes);
    info.breadthCodes = codes.summary;
    if (codes.changed) doc.breadthCodes = codes.value;
  }
  const prevTwse = doc.prev5?.twse;
  if (prevTwse?.comparisonDays >= PREV_DAYS) return { changed: calendarChanged, skipped: "already_prepared", ...info };
  const { block, fetches } = await collectPrev5(env, p.day, prevTwse, now, deps);
  Object.assign(info, { comparisonDays: block.comparisonDays, fetches, error: block.error || null });
  if (prevTwse && !(block.comparisonDays > (prevTwse.comparisonDays || 0))) return { changed: calendarChanged, ...info };
  doc.prev5 = { twse: block, tpex: TPEX_PREV5 };
  return { changed: true, ...info };
}

/** 每天第一次（08:00）：記今天的行事曆、算好權重、代號清單與前 5 日同時間。 */
export async function prepareMarketDaily(env, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  const p = taipeiParts(now);
  if (p.weekday === 0 || p.weekday === 6) return { ok: true, skipped: "weekend" };
  const doc = await readDaily(env, p.day);
  const { changed, ...info } = await prepareDoc(env, doc, p, now, deps);
  if (changed) await writeDaily(env, doc);
  return { ok: true, ...info, wrote: changed };
}

/**
 * 盤中排程每分鐘呼叫：今天的 market-daily 不存在就補準備；行事曆仍未知（null）或前 5 日不齊時
 * 每 10 分鐘再試，否則整個盤中會一直停在 unknown／partial。已準備好只多一次 KV 讀取。
 */
export async function ensureMarketDaily(env, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  const p = taipeiParts(now);
  const doc = await readJson(env, DAILY_PREFIX + p.day);
  const closed = doc?.calendar?.closed;
  if (closed === true || (closed === false && doc.prev5?.twse?.comparisonDays >= PREV_DAYS)) return { ok: true, skipped: "already_prepared" };
  if (doc?.calendar && p.minuteOfDay % PREP_RETRY_EVERY !== 0) return { ok: true, skipped: "retry_later" };
  return prepareMarketDaily(env, { ...deps, now: () => now });
}

function mergePreOpenMarket(prev, parsed, fetchedAt) {
  if (!parsed || parsed.error) {
    return { ...(prev || {}), source: "twse-mis", fetchedAt, status: "stale", error: parsed?.error || "fetch_failed" };
  }
  // 邊緣快取偶爾回前一交易日或較早的一分鐘，不能蓋掉已拿到的試撮值。
  const prevAsOf = Date.parse(prev?.asOf || "");
  if (Number.isFinite(prevAsOf) && !(Date.parse(parsed.asOf || "") >= prevAsOf)) {
    return { ...prev, source: "twse-mis", fetchedAt, status: "stale", error: "source_time_regressed" };
  }
  return { source: "twse-mis", fetchedAt, ...parsed };
}

const preOpenKey = (b) => JSON.stringify([b?.status, b?.asOf, b?.price, b?.prevClose, b?.reason, b?.error]);

/**
 * 盤前 08:30–08:59 每分鐘：MIS 試撮每分鐘打，寫入以 5 分鐘一格、一格最多一次（≤6 次），
 * 值沒變就不寫。08:00 沒準備好、或前 5 日不齊（每 10 分鐘）時順便補，併在同一次寫入。
 */
export async function runPreOpen(env, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  const p = taipeiParts(now);
  if (p.weekday === 0 || p.weekday === 6) return { ok: true, skipped: "weekend" };
  const doc = await readDaily(env, p.day);
  const slot = minuteToLabel(p.minuteOfDay - (p.minuteOfDay % PRE_OPEN_WRITE_EVERY));
  const canWrite = doc.preOpen?.slot !== slot;

  let prep = { changed: false };
  if (!doc.calendar || p.minuteOfDay % PREP_RETRY_EVERY === 0) prep = await prepareDoc(env, doc, p, now, deps);
  if (doc.calendar?.closed === true) {
    if (prep.changed) await writeDaily(env, doc);
    return { ok: true, skipped: "holiday", wrote: prep.changed };
  }

  const parsed = await (deps.fetchPreOpen || fetchPreOpenMis)(p.day, { fetchImpl: deps.fetchImpl || fetch });
  const fetchedAt = now.toISOString();
  const preOpen = {
    twse: mergePreOpenMarket(doc.preOpen?.twse, parsed?.twse, fetchedAt),
    tpex: mergePreOpenMarket(doc.preOpen?.tpex, parsed?.tpex, fetchedAt),
  };
  const preOpenChanged = ["twse", "tpex"].some((m) => preOpenKey(preOpen[m]) !== preOpenKey(doc.preOpen?.[m]));
  const result = {
    ok: true, slot, trial: { twse: preOpen.twse.status, tpex: preOpen.tpex.status },
    ...(prep.comparisonDays != null ? { comparisonDays: prep.comparisonDays } : {}),
    ...(prep.weights ? { weights: prep.weights } : {}),
  };
  if (!(prep.changed || preOpenChanged) || !canWrite) return { ...result, wrote: false };
  doc.preOpen = { ...preOpen, slot };
  await writeDaily(env, doc);
  return { ...result, wrote: true };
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

const FINAL_KEYS = ["twse", "sectors", "futures"];

/** 收盤三個來源各抓一次；已經在 doc.final 的不重抓。回傳 { 來源: 區塊 } 與各自的錯誤。 */
async function fetchFinals(day, missing, now, fetchImpl, sleep) {
  const fetchedAt = now.toISOString();
  const got = {};
  const errors = {};
  if (missing.includes("twse")) {
    const mi5 = await fetchMi5(day, fetchImpl);
    if (mi5.minutes) {
      const last = mi5.minutes[mi5.minutes.length - 1];
      got.twse = {
        source: MI5_SOURCE,
        asOf: new Date(`${day}T${last[0]}:00+08:00`).toISOString(),
        fetchedAt,
        status: "ok",
        cumLots: last[1],
        cumTrades: last[2],
        cumValueMillion: last[3],
        minutes: mi5.minutes,
      };
    } else errors.twse = mi5.error || "not_published_yet";
  }
  if (missing.includes("sectors")) {
    if (missing.includes("twse")) await sleep(TWSE_GAP_MS);
    const mi = await fetchMiIndex(day, fetchImpl);
    if (mi.items) got.sectors = { source: MI_INDEX_SOURCE, asOf: new Date(`${day}T13:30:00+08:00`).toISOString(), fetchedAt, status: "ok", items: mi.items };
    else errors.sectors = mi.error || "not_published_yet";
  }
  if (missing.includes("futures")) {
    const tx = await fetchTaifexClose(day, fetchImpl);
    if (tx.price) {
      got.futures = {
        source: TAIFEX_SOURCE,
        asOf: new Date(`${day}T13:45:00+08:00`).toISOString(),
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
    } else errors.futures = tx.error || "not_published_yet";
  }
  return { got, errors };
}

/**
 * 收盤後（14:00 與 15:00–19:30 每 30 分）：MI_5MINS、MI_INDEX、期交所日報、上市／上櫃漲跌家數各自重試。
 * 這一輪有新來源成功就連同已定案的一起寫：只存在記憶體裡的成功值撐不到下一輪，
 * 等到齊才寫的話，來源輪流 502 時 19:30 只會留下當輪成功的。
 * 已在 final 的來源不重抓，一天最多 5 次（每個來源各自不同輪成功），同一輪成功的只算 1 次；
 * 正常是 14:00 或 15:00 一次到齊。
 */
export async function fillMarketClose(env, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  const p = taipeiParts(now);
  if (p.weekday === 0 || p.weekday === 6) return { ok: true, skipped: "weekend" };
  if (p.minuteOfDay < CLOSE_MINUTE) return { ok: true, skipped: "before_close" };
  const doc = await readDaily(env, p.day);
  const missing = FINAL_KEYS.filter((k) => !doc.final?.[k]);
  const breadthMissing = Object.keys(BREADTH_MARKETS).some((m) => !doc.final?.breadth?.[m]);
  if (!missing.length && !breadthMissing) return { ok: true, skipped: "already_filled" };
  if (doc.calendar?.closed === true) return { ok: true, skipped: "holiday" };
  const fetchImpl = deps.fetchImpl || fetch;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const { got, errors } = await fetchFinals(p.day, missing, now, fetchImpl, sleep);
  if (breadthMissing) {
    const breadth = await fetchBreadthClose(p.day, doc.final?.breadth, { fetchImpl, sleep, fetchedAt: now.toISOString() });
    if (breadth.changed) got.breadth = breadth.value;
    if (breadth.errors) errors.breadth = breadth.errors;
  }
  const result = { ok: true, got: Object.keys(got), ...(Object.keys(errors).length ? { errors } : {}) };
  if (!Object.keys(got).length) return { ...result, wrote: false };
  doc.final = { ...(doc.final || {}), ...got };
  await writeDaily(env, doc);
  return { ...result, filled: p.day, ...(got.twse ? { cumValueMillion: got.twse.cumValueMillion } : {}), wrote: true };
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

const MARKETS = ["twse", "tpex"];
const hasQuote = (block) => Number.isFinite(Date.parse(block?.asOf || ""));

// 每一區「有值」與「收盤定案」的判斷；權重沒有收盤來源。
const LOOKUP = {
  twse: { has: hasQuote, final: (d) => d?.final?.twse?.minutes?.length },
  tpex: { has: hasQuote, final: (d) => d?.final?.tpex?.minutes?.length },
  sectors: { has: (b) => b?.items?.length > 0, final: (d) => d?.final?.sectors?.items },
  weights: { has: (b) => b?.items?.length > 0, final: () => false },
  futures: { has: (b) => b?.price > 0, final: (d) => d?.final?.futures?.price },
  breadth: { has: (b) => MARKETS.some((m) => Number.isFinite(b?.[m]?.up)), final: (d) => d?.final?.breadth?.twse || d?.final?.breadth?.tpex },
};
const LOOKUP_KEYS = Object.keys(LOOKUP);

/**
 * 每一區各自往回找最近一次有值的區塊。當天第一次 MIS 就失敗時，intraday 裡只有 { error }，
 * 不能擋住前一交易日的值；這時帶回前一交易日的值，並附上較新那次失敗（failure）。
 * intraday:<day> 只留 36 小時；過期後退到 market-daily 收盤補的 final（留 10 天），連假後也找得到最後一個交易日。
 * 今天的區塊沒有值也沒有 error（例如權重還沒算好只有 reason）時另外帶回 pending，讓讀取端說明原因。
 */
async function latestMarkets(env, today, todayDaily) {
  const found = {};
  const failure = {};
  const pending = {};
  const dailies = new Map([[today, todayDaily]]);
  const dailyOf = async (day) => {
    if (!dailies.has(day)) dailies.set(day, await readJson(env, DAILY_PREFIX + day));
    const doc = dailies.get(day);
    return doc?.day === day ? doc : null;
  };
  for (let i = 0; i < KV_LOOKBACK_DAYS && LOOKUP_KEYS.some((k) => !found[k]); i++) {
    const day = shiftDay(today, -i);
    if (isWeekend(day)) continue;
    const market = (await readJson(env, INTRADAY_PREFIX + day))?.market;
    for (const k of LOOKUP_KEYS) {
      if (found[k]) continue;
      const block = market?.[k];
      if (LOOKUP[k].has(block)) found[k] = { day, block };
      else if (block?.error && !failure[k]) failure[k] = { error: block.error, fetchedAt: block.fetchedAt || null };
      else if (block && day === today && !MARKETS.includes(k)) pending[k] = block;
    }
    if (LOOKUP_KEYS.every((k) => found[k])) break;
    const daily = await dailyOf(day);
    for (const k of LOOKUP_KEYS) if (!found[k] && LOOKUP[k].final(daily)) found[k] = { day, block: null };
  }
  const out = {};
  for (const k of LOOKUP_KEYS) {
    const f = failure[k] || null;
    if (!found[k]) { out[k] = { day: pending[k] ? today : null, block: pending[k] || null, daily: null, failure: f }; continue; }
    out[k] = { ...found[k], daily: await dailyOf(found[k].day), failure: f };
  }
  return out;
}

// 退回前一交易日的資料：盤中就是過期，其他時段是正常的收盤值；之後那天抓過卻失敗也是過期。
const pastDayStatus = (state, now, failure) => (failure || isLiveSession(state, now) ? "stale" : "closed");

// closed／stale／suspect 優先；比較天數不足另由 comparisonDays／comparisonReason 表達。
function combineStatus(base, comparisonDays) {
  if (base !== "ok") return base;
  return comparisonDays < PREV_DAYS ? "partial" : "ok";
}

function comparisonReason(marketKey, prev, days) {
  if (marketKey === "tpex") return TPEX_PREV5.reason;
  if (!prev) return "前 5 日同時間資料還沒準備好（每天 08:00 由排程向證交所 MI_5MINS 取得）。";
  if (days < PREV_DAYS) {
    const notes = [prev.error, prev.missingDays?.length ? `${prev.missingDays.join("、")} 證交所沒有資料` : null].filter(Boolean);
    return `前 5 日同時間只有 ${days} 天可比${notes.length ? `（${notes.join("；")}）` : ""}。`;
  }
  return null;
}

function turnoverSummary(marketKey, block, day, daily, state, now, failure = null) {
  const final = daily?.day === day ? daily.final?.[marketKey] : null;
  const base = day !== state.today ? pastDayStatus(state, now, failure) : final ? "closed" : freshness(block, state, now);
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
    ...(failure ? { error: failure.error } : !final && block.error ? { error: block.error } : {}),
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

function indexBlock(marketKey, { day, block, daily, failure }, state, now) {
  if (!block) {
    return {
      source: null, asOf: null, fetchedAt: null,
      status: pastDayStatus(state, now, failure),
      ...(failure ? { error: failure.error } : {}),
      day,
      reason: day ? "index_cache_expired" : "no_cached_data",
      turnover: day ? turnoverSummary(marketKey, null, day, daily, state, now, failure) : null,
    };
  }
  const status = day === state.today ? freshness(block, state, now) : pastDayStatus(state, now, failure);
  const error = failure?.error || block.error;
  return {
    source: block.source,
    asOf: block.asOf || null,
    fetchedAt: failure?.fetchedAt || block.fetchedAt || null,
    status,
    ...(error ? { error } : {}),
    day,
    price: block.price ?? null,
    prevClose: block.prevClose ?? null,
    change: block.change ?? null,
    changePct: block.changePct ?? null,
    open: block.open ?? null,
    high: block.high ?? null,
    low: block.low ?? null,
    turnover: turnoverSummary(marketKey, block, day, daily, state, now, failure),
  };
}

function missingBlock(day, state, now, extra = {}) {
  return {
    source: null, asOf: null, fetchedAt: null,
    status: pastDayStatus(state, now, null),
    day,
    reason: day ? "cache_expired" : "no_cached_data",
    ...extra,
  };
}

const blockMeta = (block, status) => ({
  source: block.source,
  asOf: block.asOf || null,
  fetchedAt: block.fetchedAt || null,
  status,
  ...(block.error ? { error: block.error } : {}),
});

/**
 * 逐筆狀態（時段內：有 error 或來源時間太舊就是 stale）再彙總：整塊本身不是 ok 就照整塊；
 * 部分過期 partial 並列出 staleCodes；全部過期 stale。
 */
function rollupItems(blockStatus, items, state, now) {
  const marked = items.map((it) => ({ ...it, status: blockStatus === "closed" ? "closed" : freshness(it, state, now) }));
  if (blockStatus !== "ok") return { status: blockStatus, items: marked };
  const staleCodes = marked.filter((it) => it.status !== "ok").map((it) => it.code);
  if (!staleCodes.length) return { status: "ok", items: marked };
  return { status: staleCodes.length === marked.length ? "stale" : "partial", staleCodes, items: marked };
}

/**
 * 類股／權值股／期貨退回前一交易日（或連一筆都沒有）時，跟指數一樣照 pastDayStatus：
 * 盤中、或今天抓過卻失敗就是 stale，整塊與逐筆一起改，並帶上今天那次失敗。
 * 前一交易日的收盤定案仍標 finalized: true（那天的值確實定案），但 status 不能是 closed，
 * 否則開盤後只剩昨日快取時看起來像今天正常收盤。
 */
function asOfToday(out, { day, failure }, state, now) {
  if (day === state.today) return out;
  const status = pastDayStatus(state, now, failure);
  if (status !== "stale") return out;
  const { staleCodes, ...rest } = out;
  return {
    ...rest,
    status,
    ...(failure ? { error: failure.error, fetchedAt: failure.fetchedAt || out.fetchedAt } : {}),
    ...(out.items ? { items: out.items.map((it) => ({ ...it, status })) } : {}),
  };
}

/**
 * 盤中用 MIS，逐檔判斷 freshness。收盤後逐檔換成 MI_INDEX 官方收盤值（finalized／source／asOf 逐檔標）；
 * MI_INDEX 沒有開高低與昨收，這幾欄沿用盤中最後一筆，另以 intraday 標出來源與時間。
 * 官方值沒涵蓋全部類股時整塊維持 partial，不冒充已定案。
 * 合併取盤中與官方的聯集：盤中只收到部分類股時，官方有、盤中沒有的類股照官方值補上（沒有開高低）。
 */
const SECTOR_INTRADAY_FIELDS = ["prevClose", "open", "high", "low"];

function sectorsBlock(block, day, daily, state, now) {
  const final = daily?.day === day ? daily.final?.sectors : null;
  const items = block?.items || [];
  if (!items.length && !final) return missingBlock(day, state, now, { items: [] });
  const live = items.length && day === state.today ? freshness(block, state, now) : "closed";
  if (live !== "closed") return { ...blockMeta(block, live), day, ...rollupItems(live, items, state, now) };
  if (!final) return { ...blockMeta(block, "partial"), day, finalized: false, finalReason: FINAL_PENDING.sectors, items: items.map((it) => ({ ...it, status: "closed", finalized: false })) };
  const seen = new Set(items.map((it) => it.name));
  const merged = items.map((it) => {
    const f = final.items[it.name];
    if (!f) return { ...it, source: block.source, status: "closed", finalized: false };
    return {
      code: it.code, name: it.name, source: final.source, asOf: final.asOf, status: "closed", finalized: true,
      price: f.close, prevClose: it.prevClose, change: f.change, changePct: f.changePct, open: it.open, high: it.high, low: it.low,
      intraday: { source: block.source, asOf: it.asOf, fields: SECTOR_INTRADAY_FIELDS },
    };
  });
  for (const [name, f] of Object.entries(final.items)) {
    if (seen.has(name)) continue;
    merged.push({ code: null, name, source: final.source, asOf: final.asOf, status: "closed", finalized: true, price: f.close, prevClose: null, change: f.change, changePct: f.changePct, open: null, high: null, low: null });
  }
  const pending = merged.filter((it) => !it.finalized);
  if (!pending.length) return { ...blockMeta(final, "closed"), day, finalized: true, items: merged };
  return {
    ...blockMeta(final, "partial"),
    day,
    finalized: false,
    finalReason: `證交所 MI_INDEX 沒有 ${pending.map((it) => it.name).join("、")} 的收盤值，這幾檔是盤中最後一筆（finalized false）。`,
    items: merged,
  };
}

function weightsBlock(block, day, state, now) {
  const base = { method: "estimate", note: WEIGHTS_NOTE };
  if (!block) return missingBlock(day, state, now, { ...base, items: [] });
  const live = day === state.today ? freshness(block, state, now) : "closed";
  if (!block.items?.length) {
    return {
      ...blockMeta(block, live),
      ...base, day, items: [],
      reason: block.reason === "weights_not_prepared" ? "今天的權重還沒算好（每天 08:00 由排程向證交所 openapi 取得）。" : "no_cached_data",
    };
  }
  const { source, asOf, fetchedAt, status, error, method, items, ...fields } = block;
  return { ...blockMeta(block, live), ...base, day, ...fields, ...rollupItems(live, items, state, now) };
}

// 收盤基差要用 13:30 的加權指數收盤；快取裡最後一筆早於 13:30 就不算。
function closingIndex(twse, day) {
  const at = Date.parse(twse?.asOf || "");
  if (!(twse?.price > 0) || !Number.isFinite(at)) return { price: null, reason: "加權指數收盤值不在快取裡，無法計算收盤基差。" };
  const p = taipeiParts(new Date(at));
  if (p.day !== day || p.minuteOfDay < CLOSE_MINUTE) return { price: null, reason: `加權指數最後一筆是 ${p.day} ${p.label}，不是 13:30 收盤值，無法計算收盤基差。` };
  return { price: twse.price, reason: null };
}

function contractFields(contractMonth, code, name, day) {
  const [y, m] = (contractMonth || "").split("-").map(Number);
  const settlementDate = y && m ? settlementDateOf(y, m) : null;
  return { contract: code, name, contractMonth: contractMonth || null, settlementDate, settlementDay: settlementDate ? day === settlementDate : null };
}

function futuresBlock(block, day, daily, state, now, twse) {
  const final = daily?.day === day ? daily.final?.futures : null;
  if (!block?.price && !final) return missingBlock(day, state, now);
  const contract = contractFields(block?.contractMonth, block?.contract ?? null, block?.name ?? null, day);
  const live = block?.price && day === state.today ? freshness(block, state, now) : "closed";
  const intraday = block?.price
    ? {
      price: block.price, prevSettle: block.prevSettle ?? null, change: block.change ?? null, changePct: block.changePct ?? null,
      high: block.high ?? null, low: block.low ?? null, indexPrice: block.indexPrice ?? null, indexAsOf: block.indexAsOf ?? null,
      basis: block.basis ?? null, basisPct: block.basisPct ?? null, basisReason: block.basisReason ?? null,
    }
    : null;
  if (live !== "closed") return { ...blockMeta(block, live), day, ...contract, ...intraday };
  if (!final) return { ...blockMeta(block, "partial"), day, ...contract, finalized: false, finalReason: FINAL_PENDING.futures, ...intraday };
  const index = closingIndex(twse, day);
  // 定案以日報的合約為準；換月時盤中快取可能是另一個合約，名稱與昨結算只在同一合約時沿用。
  const sameContract = block?.contractMonth === final.contractMonth;
  return {
    ...blockMeta(final, "closed"),
    day,
    ...contractFields(final.contractMonth, contractCodeOf(final.contractMonth), sameContract ? block.name ?? null : null, day),
    finalized: true,
    price: final.price,
    prevSettle: sameContract ? block.prevSettle ?? null : null,
    change: final.change,
    changePct: final.changePct,
    open: final.open,
    high: final.high,
    low: final.low,
    indexPrice: index.price,
    indexAsOf: index.price ? twse.asOf : null,
    ...basisOf(final.price, index.price),
    basisReason: index.reason,
    basisNote: "收盤基差：期貨一般時段收盤（13:45）− 加權指數收盤（13:30）。",
  };
}

// 一輪 5 分鐘；來源時間連兩輪沒前進才算 stale。
const BREADTH_STALE_AFTER_MS = 12 * 60 * 1000;
const BREADTH_NOTE = "盤中是 MIS 個股報價分批統計（普通股：4 位數代號，上市約 11 批、上櫃約 9 批，每 5 分鐘一輪），windowStart～windowEnd 是這一輪各批 MIS 資料時間的最早與最晚，fetchedAt 是抓取時間；漲停／跌停以 MIS 的漲跌停價判斷，也算在上漲／下跌裡。收盤後換成證交所 MI_INDEX 與櫃買中心公布的家數（finalized true）。";

function breadthMarket(market, block, day, daily, state, now) {
  const final = daily?.day === day ? daily.final?.breadth?.[market] : null;
  const live = block?.[market] || null;
  const open = state.session === "open" && day === state.today;
  if (open && live) {
    const old = !(now.getTime() - Date.parse(live.asOf || "") <= BREADTH_STALE_AFTER_MS);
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

/** 退回前一交易日時跟其他區一樣：盤中或今天抓過卻失敗就是 stale。 */
function breadthBlock({ day, block, daily, failure }, state, now) {
  const out = { note: BREADTH_NOTE };
  const past = day && day !== state.today ? pastDayStatus(state, now, failure) : null;
  for (const m of MARKETS) {
    const b = breadthMarket(m, block, day, daily, state, now);
    out[m] = past === "stale" ? { ...b, status: "stale", ...(failure ? { error: failure.error } : {}) } : b;
  }
  return out;
}

async function readContext(env, now) {
  const today = taipeiParts(now).day;
  const todayDaily = await readJson(env, DAILY_PREFIX + today);
  const state = marketState(now, holidayFromDaily(todayDaily, today));
  const markets = await latestMarkets(env, today, todayDaily);
  return { state, markets, todayDaily };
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

function preOpenBlock(block, state, now) {
  if (!block) return null;
  const { slot, ...rest } = block;
  return { ...rest, status: freshness(block, state, now, { session: "pre_open", staleAfterMs: PRE_OPEN_STALE_MS }) };
}

export async function readMarketSnapshot(env, args = {}, now = new Date()) {
  if (!env?.health_kv) return { ok: false, error: "沒有 KV 綁定，無法讀取市場快取" };
  const asked = Array.isArray(args.sections) && args.sections.length ? args.sections.map(String) : SNAPSHOT_SECTIONS;
  const sections = asked.filter((s) => SNAPSHOT_SECTIONS.includes(s));
  const unsupported = asked.filter((s) => !SNAPSHOT_SECTIONS.includes(s));
  const { state, markets, todayDaily } = await readContext(env, now);
  const out = { ok: true, generatedAt: now.toISOString(), sections };
  if (sections.includes("state")) out.state = stateBlock(state, todayDaily);
  if (sections.includes("index")) {
    out.index = {};
    for (const m of MARKETS) {
      out.index[m] = indexBlock(m, markets[m], state, now);
      out.index[m].preOpen = preOpenBlock(todayDaily?.day === state.today ? todayDaily.preOpen?.[m] : null, state, now);
    }
  }
  const { sectors: sec, weights: w, futures: fut } = markets;
  if (sections.includes("sectors")) out.sectors = asOfToday(sectorsBlock(sec.block, sec.day, sec.daily, state, now), sec, state, now);
  if (sections.includes("weights")) out.weights = asOfToday(weightsBlock(w.block, w.day, state, now), w, state, now);
  if (sections.includes("futures")) out.futures = asOfToday(futuresBlock(fut.block, fut.day, fut.daily, state, now, markets.twse.block), fut, state, now);
  if (sections.includes("breadth")) out.breadth = breadthBlock(markets.breadth, state, now);
  if (unsupported.length) out.unsupportedSections = unsupported;
  return out;
}

/** 給既有工具的 index 物件用：上市成交量摘要，沒有就 { turnover: null, reason }。 */
export async function readTaiexTurnover(env, now = new Date()) {
  if (!env?.health_kv) return { turnover: null, reason: "no_kv" };
  try {
    const { state, markets } = await readContext(env, now);
    const { day, block, daily, failure } = markets.twse;
    const turnover = day ? turnoverSummary("twse", block, day, daily, state, now, failure) : null;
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

  // 收盤後的 MI_5MINS 是定案值，有就優先，量比、預估與 close 欄位才會一致。
  const fromFinal = Boolean(final?.minutes?.length);
  const rows = fromFinal ? final.minutes.map(([t, lots, trades]) => [t, lots, trades]) : block?.turnover?.length ? block.turnover : null;
  const src = fromFinal ? final : block;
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
  // 270 分鐘 × 5 天，逐列線性掃描會在 Worker 上吃掉十幾 ms CPU；每天先建一次查表。
  const lookups = prevDays.map((d) => minuteLookup(d.minutes));
  const series = rows
    .filter((r, i) => interval === 1 || i === rows.length - 1 || (labelToMinute(r[0]) - 9 * 60) % interval === 0)
    .map(([t, lots, trades]) => {
      const minute = labelToMinute(t);
      const same = lookups.map((at) => at(minute)?.[1]).filter((x) => x > 0);
      const avg = same.length ? Math.round(same.reduce((s, x) => s + x, 0) / same.length) : null;
      return [t, lots, trades, avg, avg ? Math.round((lots / avg) * 100) / 100 : null];
    });
  const last = rows[rows.length - 1];
  const cmp = turnoverComparison(last[1], last[0], prevDays);
  const base = fromFinal || day !== today ? "closed" : freshness(block, state, now);
  return {
    ok: true,
    found: true,
    day,
    market,
    interval,
    source: src.source || null,
    asOf: src.asOf || null,
    fetchedAt: src.fetchedAt || null,
    status: combineStatus(base, cmp.comparisonDays),
    ...(!fromFinal && block.error ? { error: block.error } : {}),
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
