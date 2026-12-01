/**
 * functions/market-snapshot.js — 大盤快照：排程寫 KV、MCP 工具只讀 KV。
 *
 * KV（health_kv）：
 *   intraday:<day>.market   盤中每分鐘那一次寫入裡順便帶（不增加寫入次數）：
 *                           { v, twse, tpex, sectors, weights, futures, breadth, prep? }
 *                           twse／tpex 含指數欄位與 turnover [[HH:MM, 張, 筆], ...]；
 *                           sectors 是以類股代碼為 key 的狀態表 { codes: { tNN: { name, value, error } } }（見 market-data.js）；
 *                           breadth 是漲跌家數：每批最近一次的家數＋每 5 分鐘一輪的加總；
 *                           prep = 盤中補建的 { calendar, prev5, weights, breadthCodes }，讀取時與 market-daily 合併
 *   market-daily:<day>      { v, day, calendar, prev5:{ twse, tpex }, weights, breadthCodes:{ twse, tpex }, preOpen:{ twse, tpex, futures?, slot },
 *                             final:{ twse, sectors, futures, breadth:{ twse, tpex } }, sectorNames:{ tNN: 名稱 } }
 *                           sectorNames 是當天盤中看過的類股代碼→名稱，收盤時跟著寫，隔天對前日清單用
 *                           寫入次數（一天）：
 *                           - 08:00 準備（行事曆＋前 5 日＋權重＋漲跌家數代號清單）1 次；08:00 沒跑到時由第一個盤中排程補 1 次
 *                           - 08:30–08:59 盤前：MIS 每分鐘打，但每 5 分鐘一格最多寫 1 次（≤6 次），
 *                             前 5 日、權重或代號清單不齊時的補抓也併在這幾次裡，不會單獨為它們寫；
 *                             08:45 台指期開盤後的期貨快取（preOpen.futures）也搭這幾次，09:00 起改由盤中排程寫 intraday
 *                           - 盤中 0 次：補建只寫進 intraday 那一次 put；唯一例外是盤前行事曆失敗、
 *                             盤中才查到休市，補記休市 1 次（recordMarketClosed）
 *                           - 收盤後（14:00、15:00–19:30 每 30 分）：盤中補建落地；MI_5MINS、MI_INDEX、期交所日報、
 *                             上市／上櫃漲跌家數各自重試到定案。最多 3 次（closeWrites 計數）：有新資料才寫、
 *                             最後一次留給全部定案或 19:30 收尾；失敗原因變了不單獨寫
 *                           一天最多 1＋6＋3 次；休市平日 1 次（盤前沒查到時改由盤中或收盤後補記，仍是 1 次）。
 *
 * 資料只供個人使用，不轉散布。
 */
import { calendarSession } from "./market-calendar.js";
import { fetchReport as fetchTaifexReport, regularCloseOf } from "./taifex-tx.js";
import {
  taipeiParts, labelToMinute, minuteToLabel, marketState, freshness, isLiveSession, parseMisIndices, parsePreOpenMis,
  mergeMarketMinute, parseMi5Rwd, parseMi5OpenApi, minuteLookup, turnoverComparison, mi5Missing, priceChange, MIS_CHANNELS,
  SECTOR_CODES, parseMisSectors, mergeSectors, parseMiIndexSectors,
  sectorItems, sectorErrors, hasSectorValue, sectorNameMap, sectorRoster, sectorGaps,
  computeWeights, parseMisStocks, mergeWeights, WEIGHT_TOP,
  parseMisFutures, mergeFutures, basisOf, settlementDateOf, contractCodeOf, futuresSession, futuresCloseLabel,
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
/**
 * 單次排程 fetch＋Cache API 的上限（免費 Worker 共用 50 次）。由結構保證，不是執行期計數：
 *   行事曆 calendarSession：證交所 3（match＋fetch＋put）＋辦公日曆每年 3，往回 31 天最多跨兩年 → 9
 *   MI_5MINS rwd MI5_FETCHES_PER_RUN 2＋OpenAPI 備援 1（只有「最近交易日」那一格）→ 3
 *   權重（還沒算好時）：股數＋STOCK_DAY_ALL 2；基準日檢查走同一份行事曆，不另打
 *   盤前 MIS 試撮 1＋08:45 起台指期 futures_side 1；收盤 MI_5MINS＋MI_INDEX＋期交所日報 3
 * 最壞是 08:45 之後的盤前那一分鐘：9＋3＋2＋2 = 16。tests/market-snapshot.test.mjs 的預算測試以長假後＋行事曆全失敗驗證。
 */
export const SUBREQUEST_BUDGET = 16;
// 證交所 rwd 短時間連打會被暫時封鎖 IP，循序且間隔送出。
const TWSE_GAP_MS = 2500;
const FETCH_TIMEOUT_MS = 8000;
const OPEN_MINUTE = 9 * 60;
const FUTURES_OPEN_MINUTE = 8 * 60 + 45;
const sessionOpenMinute = (session) => (session === "futures" || session === "futures_last_day" ? FUTURES_OPEN_MINUTE : OPEN_MINUTE);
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
  breadthTwse: "收盤後的證交所 MI_INDEX 漲跌家數還沒取得，數字是盤中最後一輪 MIS 統計。",
  breadthTpex: "收盤後的櫃買中心漲跌家數還沒取得，數字是盤中最後一輪 MIS 統計。",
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

const CALENDAR_UNKNOWN = { closed: null, reason: null, source: null };

/**
 * 每次排程進來只建一次行事曆，往下傳給 prepareDoc／collectPrev5／fillMarketClose：同一天只查一次，
 * 查不到（null）也記住，不在同一次排程裡重打。subrequest 上限見 SUBREQUEST_BUDGET。
 */
function withRunCalendar(deps) {
  if (deps.runCalendar) return deps;
  const base = deps.marketClosedStatus || calendarSession();
  const memo = new Map();
  const runCalendar = (day) => {
    if (!memo.has(day)) memo.set(day, Promise.resolve().then(() => base(day)).then((r) => r || CALENDAR_UNKNOWN, () => CALENDAR_UNKNOWN));
    return memo.get(day);
  };
  return { ...deps, runCalendar };
}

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
  return (await kvRead(env, key)).value;
}

/** KV 讀取失敗（暫時性）回 { value: null, error }；不存在或內容壞掉回 { value: null }。 */
async function kvRead(env, key) {
  let raw;
  try {
    raw = await env.health_kv.get(key);
  } catch {
    return { value: null, error: "kv_read_failed" };
  }
  try {
    return { value: raw ? JSON.parse(raw) : null };
  } catch {
    return { value: null };
  }
}

const writeDaily = (env, doc) => env.health_kv.put(DAILY_PREFIX + doc.day, JSON.stringify(doc), { expirationTtl: DAILY_TTL_SECONDS });

// 收盤補的 final 可能只有失敗原因、沒有分鐘列；有分鐘列才算「有這一天的資料」。
const usableFinal = (daily, market) => (daily?.final?.[market]?.minutes?.length ? daily.final[market] : null);
const finalMissing = (final) => mi5Missing(final?.minutes);
const completeMinutes = (minutes) => Boolean(minutes?.length) && !mi5Missing(minutes).length;

/**
 * 分鐘列最後一列的來源時間（ms）。分鐘標籤是「累計到 HH:MM:00」，13:29:55 也標 13:30，
 * 所以比新舊一律看第 5 欄的秒數；舊格式沒有秒數時只知道落在 (HH:MM-1:00, HH:MM:00]，取最早的 5 秒格，寧可當舊。
 */
function minutesSourceMs(day, minutes) {
  const last = minutes?.[minutes.length - 1];
  if (!last) return -Infinity;
  const time = typeof last[4] === "string" ? last[4] : `${minuteToLabel(labelToMinute(last[0]) - 1)}:05`;
  return Date.parse(`${day}T${time}+08:00`);
}

/**
 * 兩份資料該留哪一份，所有比較點都走這裡，順序固定：
 * 1. 候選的來源時間早於現有的 → "regressed"，不管它缺項少多少；
 * 2. 再比缺項數：候選缺得多 → "less_complete"；
 * 3. 缺得少、或一樣多但較新 → "take"；時間與缺項都一樣 → "same"（由呼叫端決定要不要換）。
 * 參數是 { at: 來源時間 ms, missing: 缺項數 }；現有的沒有來源時間時視為最舊。
 */
function judgeCandidate(kept, candidate) {
  if (!kept) return "take";
  const keptAt = Number.isFinite(kept.at) ? kept.at : -Infinity;
  if (!(candidate.at >= keptAt)) return "regressed";
  if (candidate.missing > kept.missing) return "less_complete";
  return candidate.missing < kept.missing || candidate.at > keptAt ? "take" : "same";
}

// 收盤報表和 MIS 比的時候，金額不算缺項：MIS 本來就沒有金額，算進去會讓舊報表永遠贏過較新的 MIS。
const turnoverMissing = (minutes) => mi5Missing(minutes).filter((k) => k !== "cumValueMillion").length;

/**
 * 當日累計量用哪一份：以 MI_5MINS 為現有值、MIS 為候選，照 judgeCandidate 決定。
 * 完整報表有收盤列，MIS 沒有，所以只要 MIS 不是缺項更少就用報表；同一時刻也用報表（有官方筆數）。
 * 回傳 { final, complete }，final 為 null 表示用 MIS。
 */
function pickTurnover(daily, day, market, block) {
  const final = daily?.day === day ? usableFinal(daily, market) : null;
  if (!final) return { final: null, complete: false };
  const complete = !finalMissing(final).length;
  if (!block?.turnover?.length) return { final, complete };
  const verdict = judgeCandidate(
    { at: minutesSourceMs(day, final.minutes), missing: turnoverMissing(final.minutes) },
    { at: Date.parse(block.asOf || ""), missing: turnoverMissing(block.turnover) },
  );
  return verdict === "take" ? { final: null, complete: false } : { final, complete };
}

const prev5Days = (doc) => doc?.prev5?.twse?.comparisonDays ?? -1;
// noDataDays 是行事曆不明時「沒資料就當非交易日」的推論；還有這種日子就不算準備好，
// 每次排程都重走一次範圍，行事曆恢復後確認開市的改成缺口、第六天退出比較。
const unverifiedDays = (b) => b?.noDataDays?.length || 0;
const prev5Settled = (b) => (b?.comparisonDays ?? -1) >= PREV_DAYS && !unverifiedDays(b);

/**
 * 影響下一次排程決策的前 5 日狀態：哪幾天、到哪一分鐘、哪幾天確認沒資料、哪幾天當非交易日跳過、最近的失敗原因。
 * 這些有變才寫；fetchedAt 不算，免得每次重試都寫一樣的內容。
 */
const prev5Key = (b) => JSON.stringify([
  (b?.days || []).map((d) => [d.day, d.minutes?.[d.minutes.length - 1]?.[0] ?? null]),
  b?.missingDays || [],
  b?.noDataDays || [],
  b?.error || null,
]);

/**
 * market-daily 與盤中補建（intraday:<day>.market.prep）合併：行事曆取有定論的；
 * 前 5 日照 judgeCandidate：較舊的補建不採用，較新但天數較少的也不能蓋掉較完整的舊結果；
 * 權重與漲跌家數代號清單 market-daily 沒有才用盤中補的（代號清單逐市場）。
 */
function withPrep(daily, prep, day) {
  const base = daily?.day === day ? daily : { v: 1, day };
  if (!prep) return base;
  const out = { ...base };
  if (prep.calendar && base.calendar?.closed == null && (prep.calendar.closed != null || !base.calendar)) out.calendar = prep.calendar;
  // 未驗證的推論日也算缺：行事曆恢復後少一天但已驗證的結果，才蓋得掉先前湊滿五天的推論。
  const side = (doc) => ({ at: Date.parse(doc.prev5.twse?.fetchedAt || ""), missing: PREV_DAYS - Math.max(prev5Days(doc), 0) + unverifiedDays(doc.prev5.twse) });
  if (prep.prev5 && judgeCandidate(base.prev5 ? side(base) : null, side(prep)) === "take") out.prev5 = prep.prev5;
  if (prep.weights?.pool?.length && !base.weights?.pool?.length) out.weights = prep.weights;
  if (prep.breadthCodes) out.breadthCodes = mergeCodeLists(base.breadthCodes, prep.breadthCodes);
  return out;
}

/** 漲跌家數代號清單逐市場合併：market-daily 有的市場用它的，沒有才用盤中補的。 */
function mergeCodeLists(daily, prep) {
  if (!prep) return daily || null;
  const out = { ...(daily || {}) };
  for (const m of Object.keys(BREADTH_MARKETS)) if (!out[m]?.codes?.length && prep[m]?.codes?.length) out[m] = prep[m];
  return out;
}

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
 * 這一分鐘要用的名單：權值股取當天 market-daily 的 weights（08:00 算好），沒有就看盤中補建的 prep.weights；
 * 漲跌家數代號清單也一樣，逐市場先看 market-daily、再看 prep。
 * 讀不到 KV（暫時失敗）和「還沒算好」要分開：前者帶 basisError，合併時保留上一次的估算。
 */
async function minuteBasis(env, today) {
  if (!env?.health_kv) return { basis: null, breadthCodes: null };
  const daily = await kvRead(env, DAILY_PREFIX + today);
  const doc = daily.value?.day === today ? daily.value : null;
  const fromDaily = doc?.weights?.pool?.length ? doc.weights : null;
  const codesReady = (codes) => Object.keys(BREADTH_MARKETS).every((m) => codes?.[m]?.codes?.length);
  if (fromDaily && codesReady(doc.breadthCodes)) return { basis: fromDaily, breadthCodes: doc.breadthCodes };
  const intraday = await kvRead(env, INTRADAY_PREFIX + today);
  const prep = intraday.value?.market?.prep;
  const breadthCodes = mergeCodeLists(doc?.breadthCodes, prep?.breadthCodes);
  const basis = fromDaily || (prep?.weights?.pool?.length ? prep.weights : null);
  if (basis) return { basis, breadthCodes };
  return daily.error || intraday.error ? { basis: null, basisError: daily.error || intraday.error, breadthCodes } : { basis: null, breadthCodes };
}

/** 每分鐘一次：getStockInfo 一個批次（45 個 channel）＋ futures_side.txt，兩者並行；之後再循序送漲跌家數的批次。 */
export async function fetchMarketMinute(env, today, { fetchImpl = fetch, now = () => new Date(), sleep = defaultSleep } = {}) {
  const startedAt = now().getTime();
  const { basis, basisError, breadthCodes } = await minuteBasis(env, today);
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
      weights: { basis, ...(basisError ? { basisError } : {}), stocks: parseMisStocks(batch.value.json, today, codes) },
    }
    : failedMinute(errText(batch.reason));
  out.futures = futures.status === "fulfilled" ? parseMisFutures(futures.value.json, today) : { error: errText(futures.reason) };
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

/**
 * 盤前 08:45 起的台指期：只打 futures_side.txt。夜盤收在 05:00、日期也是今天，
 * 來源時間早於 08:45 的不是今天日盤，當作還沒開盤。
 */
export async function fetchPreOpenFutures(today, { fetchImpl = fetch } = {}) {
  try {
    const { json } = await fetchJson(MIS_FUTURES_URL, { fetchImpl, headers: { referer: MIS_REFERER } });
    const parsed = parseMisFutures(json, today);
    if (parsed.asOf && taipeiParts(new Date(parsed.asOf)).minuteOfDay < FUTURES_OPEN_MINUTE) return { error: "futures_not_open" };
    return parsed;
  } catch (e) {
    return { error: errText(e) };
  }
}

/**
 * 權值股與基差都用「這一分鐘併好的大盤」：大盤沒有新值時它們不拿舊指數重算。
 * prep 是這一分鐘的盤中補建結果；沒有就沿用上一次的，收盤後由 fillMarketClose 落地。
 */
export function mergeMarket(prev, parsed, now, prep = null) {
  const twse = mergeMarketMinute(prev?.twse, parsed?.twse, now);
  const keptPrep = prep || prev?.prep;
  return {
    v: 1,
    twse,
    tpex: mergeMarketMinute(prev?.tpex, parsed?.tpex, now),
    sectors: mergeSectors(prev?.sectors, parsed?.sectors, now),
    weights: mergeWeights(prev?.weights, parsed?.weights, twse, now),
    futures: mergeFutures(prev?.futures, parsed?.futures, twse, now),
    breadth: mergeBreadth(prev?.breadth, parsed?.breadth, now),
    ...(keptPrep ? { prep: keptPrep } : {}),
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
 * 只有被擋（主批回安全頁等非 JSON，或途中某批回安全頁）才停，剩下的記 intraday_source_blocked；
 * 主批逾時或 502 不代表 MIS 擋人，家數批次照送，只受這一分鐘的時間預算限制。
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
    expected[market] = codeLists?.[market]?.codes?.length || null;
  }
  let stop = mainError === "not_json" ? BREADTH_BLOCKED : null;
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

/**
 * 前幾日的報表沒到 13:30 或缺累計欄位（例如只發布到 10:20）就不能當完整交易日：
 * 當成這一天的錯誤處理（停下、記原因、下次排程再補），不進比較天數。
 */
function completeOrError(got) {
  if (!got.minutes) return got;
  const missing = mi5Missing(got.minutes);
  return missing.length ? { error: `mi5_incomplete:${missing.join(",")}` } : got;
}

/**
 * KV 裡各日 market-daily 已完整的日子（當天收盤補的 final、它的前 5 日）。每份文件只存當時抓到的部分，
 * 要把範圍內每一份都合併；已經有 PREV_DAYS 個完整交易日比下一份文件的日期新，再舊的就不可能落在前 5 日內，才停。
 */
async function knownDaysFromKv(env, candidates) {
  const known = new Map();
  for (const day of candidates) {
    let newer = 0;
    for (const d of known.keys()) if (d > day) newer++;
    if (newer >= PREV_DAYS) break;
    const doc = await readJson(env, DAILY_PREFIX + day);
    if (doc?.day !== day) continue;
    const final = usableFinal(doc, "twse");
    if (final && completeMinutes(final.minutes) && !known.has(day)) known.set(day, final.minutes);
    for (const d of doc.prev5?.twse?.days || []) if (completeMinutes(d?.minutes) && !known.has(d.day)) known.set(d.day, d.minutes);
  }
  return known;
}

/**
 * 前 5 個交易日，分兩階段：
 *   1. 往回走出「前 5 個交易日」的範圍：KV 裡已完整的日子、稍早確認沒資料的日子直接定案，
 *      其餘（行事曆說開市或不明）先佔位。這一階段只讀 KV 與行事曆，不打 MI_5MINS。
 *   2. 依序補抓佔位的日子，每次最多 MI5_FETCHES_PER_RUN 份；遇到錯誤只停掉後面的外部請求，
 *      第 1 階段已定案的日子照用，沒補到的留缺口、標 partial，下次排程再補。
 * 行事曆不明且 MI_5MINS 沒資料的日子不算交易日，範圍再往前多走一天；這些日子記在 noDataDays，
 * 下一次排程直接跳過，不然每次都把額度花在同樣幾天上，永遠走不到更早的交易日。
 */
async function collectPrev5(env, today, existing, now, deps) {
  const fetchImpl = deps.fetchImpl || fetch;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const candidates = [];
  for (let i = 1; i <= MAX_LOOKBACK_DAYS; i++) {
    const day = shiftDay(today, -i);
    if (!isWeekend(day)) candidates.push(day);
  }
  const kvFloor = shiftDay(today, -KV_LOOKBACK_DAYS);
  const known = await knownDaysFromKv(env, candidates.filter((d) => d >= kvFloor));
  for (const d of existing?.days || []) if (completeMinutes(d?.minutes)) known.set(d.day, d.minutes);
  // 同一天稍早已確認沒資料的不再重打，免得每次都吃掉抓取額度。
  const knownMissing = new Set(existing?.missingDays || []);
  const knownNoData = new Set(existing?.noDataDays || []);
  const noDataDays = [];

  // slot：{ day, minutes } 已有資料／{ day, missing } 確認開市但沒資料／{ day, open, latest } 待補抓。
  // latest：比它新的平日全是行事曆確認的休市日、它自己確認開市 → 確定是最近交易日，才可用 OpenAPI 備援。
  const slots = [];
  let next = 0;
  let onlyClosedSoFar = true;
  const fillSlots = async () => {
    while (slots.length < PREV_DAYS && next < candidates.length) {
      const day = candidates[next++];
      if (known.has(day)) slots.push({ day, minutes: known.get(day) });
      else if (knownMissing.has(day)) slots.push({ day, missing: true });
      else {
        const cal = await deps.runCalendar(day);
        if (cal?.closed === true) continue;
        const open = cal?.closed === false;
        // 稍早已確認沒資料：行事曆仍不明就照舊跳過；行事曆後來確認開市，改當開市沒資料的缺口，不再重打。
        if (knownNoData.has(day) && !open) { noDataDays.push(day); onlyClosedSoFar = false; continue; }
        if (knownNoData.has(day)) slots.push({ day, missing: true });
        else slots.push({ day, open, latest: onlyClosedSoFar && open });
      }
      onlyClosedSoFar = false;
    }
  };
  await fillSlots();

  let fetches = 0;
  let error = null;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    if (slot.minutes || slot.missing) continue;
    if (error || fetches >= MI5_FETCHES_PER_RUN) continue;
    if (fetches) await sleep(TWSE_GAP_MS);
    fetches++;
    let got = completeOrError(await fetchMi5(slot.day, fetchImpl));
    if (got.error && slot.latest) {
      const fallback = completeOrError(await fetchMi5OpenApi(slot.day, now, fetchImpl));
      if (fallback.minutes) got = { ...fallback, source: "twse-mi5mins-openapi" };
    }
    if (got.noData) {
      // 行事曆確認開市卻沒資料：留缺口，不往前拿第六天補。行事曆不明：當作非交易日，範圍往前補一天。
      if (slot.open) slot.missing = true;
      else { noDataDays.push(slot.day); slots.splice(i--, 1); await fillSlots(); }
      continue;
    }
    if (got.error) { error = `${slot.day} ${got.error}`; continue; }
    slot.minutes = got.minutes;
    if (got.source) slot.source = got.source;
  }

  const days = slots.filter((s) => s.minutes).map(({ day, minutes, source }) => ({ day, minutes, ...(source ? { source } : {}) }));
  const missingDays = slots.filter((s) => s.missing).map((s) => s.day);
  const block = {
    source: MI5_SOURCE,
    fetchedAt: now.toISOString(),
    // noDataDays 是行事曆不明時的推論，還沒驗證前範圍可能多拿了一天，不算 ok。
    status: days.length >= PREV_DAYS && !noDataDays.length ? "ok" : "partial",
    comparisonDays: days.length,
    days,
    ...(missingDays.length ? { missingDays } : {}),
    ...(noDataDays.length ? { noDataDays: noDataDays.sort().reverse() } : {}),
    ...(error ? { error } : {}),
  };
  return { block, fetches };
}

/**
 * 要寫回 market-daily 前的讀取。KV 暫時讀不到時回 null，呼叫端這一輪不寫：
 * 拿空白文件寫回去會把已有的行事曆、前 5 日、權重、盤前試撮與收盤定案一起清掉。
 */
async function readDaily(env, day) {
  const { value, error } = await kvRead(env, DAILY_PREFIX + day);
  if (error) return null;
  return value?.day === day ? value : { v: 1, day };
}

const KV_READ_FAILED = { ok: false, error: "kv_read_failed", wrote: false };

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
 * 另外回 weightsAdded／codesAdded，盤中補建靠它們把結果放進 prep，搭 intraday 那一次寫入。
 */
async function prepareDoc(env, doc, p, now, deps) {
  const cal = await deps.runCalendar(p.day);
  // 行事曆這次抓不到（null）時不蓋掉已知的結果，也省一次寫入。
  const calendarChanged = doc.calendar?.closed !== cal.closed && (cal.closed != null || !doc.calendar);
  if (calendarChanged) doc.calendar = { closed: cal.closed, reason: cal.reason || null, source: cal.source || null, checkedAt: now.toISOString() };
  if (cal.closed === true) return { changed: calendarChanged, skipped: "holiday" };

  const info = {};
  const fetchImpl = deps.fetchImpl || fetch;
  const closedStatus = deps.runCalendar;
  const needWeights = !doc.weights?.pool?.length;
  const needCodes = Object.keys(BREADTH_MARKETS).some((m) => !doc.breadthCodes?.[m]?.codes?.length);
  // STOCK_DAY_ALL 權重和上市代號清單共用同一次下載。
  const dayAll = needWeights || !doc.breadthCodes?.twse?.codes?.length
    ? fetchJson(DAY_ALL_URL, { fetchImpl, timeoutMs: WEIGHTS_TIMEOUT_MS }).catch((e) => ({ error: errText(e) }))
    : null;
  if (needWeights) {
    const w = await prepareWeights(p.day, now, fetchImpl, closedStatus, dayAll);
    info.weights = w.error ? { error: w.error } : { basisDay: w.basisDay, top: w.pool.slice(0, WEIGHT_TOP).map((x) => x.code) };
    if (!w.error) { doc.weights = w; info.weightsAdded = true; }
  }
  if (needCodes) {
    const codes = await prepareBreadthCodes(p.day, now, fetchImpl, closedStatus, dayAll, doc.breadthCodes);
    info.breadthCodes = codes.summary;
    if (codes.changed) { doc.breadthCodes = codes.value; info.codesAdded = true; }
  }
  const prevTwse = doc.prev5?.twse;
  if (prev5Settled(prevTwse)) return { changed: calendarChanged, skipped: "already_prepared", ...info };
  const { block, fetches } = await collectPrev5(env, p.day, prevTwse, now, deps);
  Object.assign(info, { comparisonDays: block.comparisonDays, fetches, error: block.error || null });
  // block 已包含既有的完整天數；天數、缺日、失敗原因任一項變了就要存，下一次排程才不會重抓同一批日子。
  if (prevTwse && prev5Key(block) === prev5Key(prevTwse)) return { changed: calendarChanged, ...info };
  doc.prev5 = { twse: block, tpex: TPEX_PREV5 };
  return { changed: true, ...info };
}

/** 每天第一次（08:00）：記今天的行事曆、算好權重、代號清單與前 5 日同時間。 */
export async function prepareMarketDaily(env, deps = {}) {
  deps = withRunCalendar(deps);
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  const p = taipeiParts(now);
  if (p.weekday === 0 || p.weekday === 6) return { ok: true, skipped: "weekend" };
  const doc = await readDaily(env, p.day);
  if (!doc) return KV_READ_FAILED;
  const { changed, weightsAdded, codesAdded, ...info } = await prepareDoc(env, doc, p, now, deps);
  if (changed) await writeDaily(env, doc);
  return { ok: true, ...info, wrote: changed };
}

/**
 * 盤中排程每分鐘呼叫：今天的行事曆仍未知、前 5 日不齊、權重或漲跌家數代號清單沒準備好時補建（還沒有任何行事曆紀錄時每分鐘、
 * 之後每 10 分鐘），否則整個盤中會一直停在 unknown／partial。不寫 KV：有進展就回 prep，由呼叫端併進
 * intraday:<day> 那一次寫入；收盤後 fillMarketClose 再落到 market-daily。已準備好只多一次 KV 讀取。
 * KV 讀取暫時失敗時不補建：看不到已有的結果，補了也只會白打一輪外部來源。
 */
export async function ensureMarketDaily(env, deps = {}) {
  deps = withRunCalendar(deps);
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  const p = taipeiParts(now);
  if (p.weekday === 0 || p.weekday === 6) return { ok: true, skipped: "weekend" };
  const daily = await kvRead(env, DAILY_PREFIX + p.day);
  if (daily.error) return { ok: false, error: daily.error, prep: null };
  const done = (d) => d?.calendar?.closed === true
    || (d?.calendar?.closed === false && prev5Settled(d.prev5?.twse) && d.weights?.pool?.length > 0
      && Object.keys(BREADTH_MARKETS).every((m) => d.breadthCodes?.[m]?.codes?.length));
  if (done(daily.value)) return { ok: true, skipped: "already_prepared" };
  const intraday = await kvRead(env, INTRADAY_PREFIX + p.day);
  if (intraday.error) return { ok: false, error: intraday.error, prep: null };
  const doc = withPrep(daily.value, intraday.value?.market?.prep || null, p.day);
  if (done(doc)) return { ok: true, skipped: "already_prepared" };
  if (doc.calendar && p.minuteOfDay % PREP_RETRY_EVERY !== 0) return { ok: true, skipped: "retry_later" };
  const { changed, weightsAdded, codesAdded, ...info } = await prepareDoc(env, doc, p, now, deps);
  const prep = changed || weightsAdded || codesAdded
    ? {
      calendar: doc.calendar || null,
      prev5: doc.prev5 || null,
      ...(doc.weights ? { weights: doc.weights } : {}),
      ...(doc.breadthCodes ? { breadthCodes: doc.breadthCodes } : {}),
    }
    : null;
  return { ok: true, ...info, prep };
}

/**
 * 盤中排程查到今天休市時呼叫（它在那之後就直接返回，不會走到 ensureMarketDaily）：
 * 盤前行事曆失敗時 market-daily 還是 unknown，這裡把確認的休市補進去，讀取端才不會整個盤中都回 unknown。
 * 已記成休市就只多一次 KV 讀取；讀取失敗時不寫，免得每分鐘重寫。一天最多寫一次。
 * status 是呼叫端已查到的 marketClosedStatus 結果，不再重查。
 */
export async function recordMarketClosed(env, status, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  if (status?.closed !== true) return { ok: true, skipped: "not_closed" };
  const day = taipeiParts(now).day;
  let doc;
  try {
    const raw = await env.health_kv.get(DAILY_PREFIX + day);
    doc = raw ? JSON.parse(raw) : null;
  } catch {
    return { ok: false, reason: "kv_read_failed" };
  }
  if (doc?.day !== day) doc = { v: 1, day };
  if (doc.calendar?.closed === true) return { ok: true, skipped: "already_recorded", wrote: false };
  doc.calendar = { closed: true, reason: status.reason || null, source: status.source || null, checkedAt: now.toISOString() };
  await writeDaily(env, doc);
  return { ok: true, wrote: true };
}

function mergePreOpenMarket(prev, parsed, fetchedAt) {
  if (!parsed || parsed.error) {
    return { ...(prev || {}), source: "twse-mis", fetchedAt, status: "stale", error: parsed?.error || "fetch_failed" };
  }
  // 邊緣快取偶爾回前一交易日或較早的一分鐘，不能蓋掉已拿到的試撮值；
  // 較新的回應少了 z 也不能把價格洗成 null：都保留舊值與它的 asOf。
  const side = (b) => ({ at: Date.parse(b?.asOf || ""), missing: b?.price == null ? 1 : 0 });
  const verdict = Number.isFinite(Date.parse(prev?.asOf || "")) ? judgeCandidate(side(prev), side(parsed)) : "take";
  if (verdict === "regressed") return { ...prev, source: "twse-mis", fetchedAt, status: "stale", error: "source_time_regressed" };
  if (verdict === "less_complete") return { ...prev, source: "twse-mis", fetchedAt, status: "stale", error: parsed.reason || "no_trial_price" };
  const out = { source: "twse-mis", fetchedAt, ...parsed };
  // 這一筆缺昨收：沿用上一筆的昨收重算漲跌，維持 partial 並保留 missing。
  if (parsed.prevClose == null && prev?.prevClose != null) {
    out.prevClose = prev.prevClose;
    if (out.price != null) Object.assign(out, priceChange(out.price, out.prevClose));
  }
  return out;
}

const preOpenKey = (b) => JSON.stringify([b?.status, b?.asOf, b?.price, b?.prevClose, b?.reason, b?.error, b?.missing]);
const futuresKey = (b) => JSON.stringify([b?.status, b?.asOf, b?.price, b?.prevSettle, b?.high, b?.low, b?.error, b?.missing]);
// 09:00 前加權指數還沒開盤，盤前的期貨沒有同一分鐘的指數可算基差。
const PRE_OPEN_INDEX = { error: "pre_open" };

/**
 * 盤前 08:30–08:59 每分鐘：MIS 試撮每分鐘打，寫入以 5 分鐘一格、一格最多一次（≤6 次），
 * 值沒變就不寫。08:00 沒準備好、或前 5 日不齊（每 10 分鐘）時順便補，併在同一次寫入。
 * 08:45 台指期日盤開盤後同一分鐘也抓 futures_side，結果放 preOpen.futures，一樣只搭這幾格的寫入。
 */
export async function runPreOpen(env, deps = {}) {
  deps = withRunCalendar(deps);
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  const p = taipeiParts(now);
  if (p.weekday === 0 || p.weekday === 6) return { ok: true, skipped: "weekend" };
  const doc = await readDaily(env, p.day);
  if (!doc) return KV_READ_FAILED;
  const slot = minuteToLabel(p.minuteOfDay - (p.minuteOfDay % PRE_OPEN_WRITE_EVERY));
  const canWrite = doc.preOpen?.slot !== slot;

  let prep = { changed: false };
  if (!doc.calendar || p.minuteOfDay % PREP_RETRY_EVERY === 0) prep = await prepareDoc(env, doc, p, now, deps);
  if (doc.calendar?.closed === true) {
    if (prep.changed) await writeDaily(env, doc);
    return { ok: true, skipped: "holiday", wrote: prep.changed };
  }

  const fetchImpl = deps.fetchImpl || fetch;
  const futuresOpen = p.minuteOfDay >= FUTURES_OPEN_MINUTE;
  const [parsed, futuresParsed] = await Promise.all([
    (deps.fetchPreOpen || fetchPreOpenMis)(p.day, { fetchImpl }),
    futuresOpen ? (deps.fetchPreOpenFutures || fetchPreOpenFutures)(p.day, { fetchImpl }) : null,
  ]);
  const fetchedAt = now.toISOString();
  const keptFutures = doc.preOpen?.futures;
  const futures = futuresOpen ? mergeFutures(keptFutures, futuresParsed, PRE_OPEN_INDEX, now) : keptFutures;
  const preOpen = {
    twse: mergePreOpenMarket(doc.preOpen?.twse, parsed?.twse, fetchedAt),
    tpex: mergePreOpenMarket(doc.preOpen?.tpex, parsed?.tpex, fetchedAt),
    ...(futures ? { futures } : {}),
  };
  const preOpenChanged = ["twse", "tpex"].some((m) => preOpenKey(preOpen[m]) !== preOpenKey(doc.preOpen?.[m]))
    || (futuresOpen && futuresKey(futures) !== futuresKey(keptFutures));
  const result = {
    ok: true, slot, trial: { twse: preOpen.twse.status, tpex: preOpen.tpex.status },
    ...(futuresOpen ? { futures: futures.status } : {}),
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

// 收盤後 market-daily 一天最多寫 3 次（計數存在 doc.closeWrites）。有新資料才寫，並留最後一次給
// 「全部定案」或 19:30 的收尾；失敗原因、補建資料的變動只搭這幾次寫入，不單獨寫。
const CLOSE_WRITE_BUDGET = 3;
const LAST_CLOSE_RUN = 19 * 60 + 30;
const FUTURES_FINAL_FIELDS = ["change", "changePct", "open", "high", "low"];

/** 逐欄合併：新的有值就用新的，新的缺（null／沒有這欄）就保留舊值。 */
function mergeFields(old, cur) {
  const out = { ...(old || {}) };
  for (const [k, v] of Object.entries(cur)) if (v != null || !(k in out)) out[k] = v;
  return out;
}

/**
 * MI_5MINS 同一分鐘標籤的兩列：只有來源秒數相同（同一筆 5 秒資料）才逐欄互補。
 * 秒數不同就是不同時刻的累計值，整列用較新的，缺的欄位留空；13:29:55 的金額不能當 13:30 的收盤金額。
 * 沒有秒數的舊格式無從判斷是不是同一筆，也不互補。
 */
function mergeMinuteRows(old, cur) {
  const byLabel = new Map((old || []).map((r) => [r[0], r]));
  for (const r of cur) {
    const o = byLabel.get(r[0]);
    if (!o) { byLabel.set(r[0], r); continue; }
    const sameSecond = typeof r[4] === "string" && r[4] === o[4];
    if (!sameSecond) { byLabel.set(r[0], (r[4] || "") >= (o[4] || "") ? r : o); continue; }
    byLabel.set(r[0], Array.from({ length: Math.max(r.length, o.length) }, (_, i) => r[i] ?? o[i] ?? null));
  }
  return [...byLabel.values()].sort((x, y) => labelToMinute(x[0]) - labelToMinute(y[0]));
}

/**
 * 收盤漲跌家數：上市 MI_INDEX MS、上櫃 highlight。解析器缺列、缺欄、非數字一律回 error，不回半份；
 * 七欄是同一張表的一組數字，不跨次逐欄拼。has 要七欄都是數字才算有收盤值，
 * 欄位不齊的舊資料不會被當成定案，讀取端退回盤中值、收盤排程繼續重抓。
 */
function breadthFinal(market, source, prefix, url, parse, rwd) {
  return {
    source,
    prefix,
    path: ["breadth", market],
    rwd,
    has: (f) => BREADTH_CLOSE_FIELDS.every((k) => Number.isFinite(f?.[k])),
    async fetch(day, fetchImpl) {
      try {
        const got = parse((await fetchJson(url(day), { fetchImpl })).json, day);
        if (got.error || got.noData) return got;
        return { data: Object.fromEntries(BREADTH_CLOSE_FIELDS.map((k) => [k, got[k]])) };
      } catch (e) {
        return { error: errText(e) };
      }
    },
    merge: (kept, data) => data,
    data: (f) => Object.fromEntries(BREADTH_CLOSE_FIELDS.map((k) => [k, f[k] ?? null])),
    at: (day, f) => Date.parse(f.asOf || ""),
    fields: (day, data) => ({ asOf: new Date(`${day}T13:30:00+08:00`).toISOString(), ...data }),
    gaps: () => [],
  };
}
const BREADTH_CLOSE_FIELDS = ["up", "down", "flat", "noTrade", "limitUp", "limitDown", "covered"];

/**
 * 收盤來源共用一套規則，之後加來源照這張表加：
 *   fetch  → { data } | { noData } | { error }
 *   merge  同一天同一列（分鐘／類股／合約）逐欄合併，新報表缺的欄位保留舊值，不整份替換
 *   fields 合併後的資料 → 存進 final 的欄位（含 asOf）
 *   data   已存的 final → merge 用的資料（不含 asOf、狀態等欄位）
 *   at     來源時間（ms），給 judgeCandidate 比新舊
 *   gaps   跟已知集合比還缺什麼；空陣列才算定案，否則之後的排程再補
 *   path   存在 final 的哪裡（沒有就是 final.<key>）；rwd 是證交所 rwd，同一輪連打要間隔
 * 合併結果要再跟已存的比一次（judgeCandidate：時間倒退或缺項變多就不採用），合併不能讓資料變得更不完整。
 */
const FINAL = {
  twse: {
    source: MI5_SOURCE,
    prefix: "mi5",
    rwd: true,
    has: (f) => f?.minutes?.length > 0,
    async fetch(day, fetchImpl) {
      const got = await fetchMi5(day, fetchImpl);
      return got.minutes ? { data: { minutes: got.minutes } } : got;
    },
    merge: (kept, data) => ({ minutes: mergeMinuteRows(kept?.minutes, data.minutes) }),
    data: (f) => ({ minutes: f.minutes }),
    at: (day, f) => minutesSourceMs(day, f.minutes),
    fields(day, { minutes }) {
      const last = minutes[minutes.length - 1];
      return {
        asOf: new Date(minutesSourceMs(day, minutes)).toISOString(),
        cumLots: last[1],
        cumTrades: last[2],
        cumValueMillion: last[3] ?? null,
        minutes,
      };
    },
    gaps: (f) => finalMissing(f),
  },
  sectors: {
    source: MI_INDEX_SOURCE,
    prefix: "mi_index",
    rwd: true,
    has: (f) => Object.keys(f?.items || {}).length > 0,
    async fetch(day, fetchImpl) {
      const got = await fetchMiIndex(day, fetchImpl);
      return got.items ? { data: { items: got.items } } : got;
    },
    merge(kept, data) {
      const items = { ...(kept?.items || {}) };
      for (const [name, v] of Object.entries(data.items)) items[name] = mergeFields(items[name], v);
      return { items };
    },
    data: (f) => ({ items: f.items }),
    at: (day, f) => Date.parse(f.asOf || ""),
    fields: (day, { items }) => ({ asOf: new Date(`${day}T13:30:00+08:00`).toISOString(), items }),
    gaps: (f, known) => sectorGaps(f.items, known),
  },
  futures: {
    source: TAIFEX_SOURCE,
    prefix: "taifex",
    has: (f) => f?.price > 0,
    async fetch(day, fetchImpl) {
      const tx = await fetchTaifexClose(day, fetchImpl);
      if (!(tx.price > 0)) return tx.error ? tx : { noData: true };
      const contractMonth = `${tx.expiry.slice(0, 4)}-${tx.expiry.slice(4)}`;
      return { data: { contractMonth, price: tx.price, ...Object.fromEntries(FUTURES_FINAL_FIELDS.map((k) => [k, tx[k] ?? null])) } };
    },
    // 同一合約逐欄合併；合約不同（換月）就是另一份資料，整份用新的。
    merge(kept, data) {
      if (kept?.contractMonth !== data.contractMonth) return data;
      const old = Object.fromEntries(["contractMonth", "price", ...FUTURES_FINAL_FIELDS].map((k) => [k, kept[k] ?? null]));
      return mergeFields(old, data);
    },
    data: (f) => Object.fromEntries(["contractMonth", "price", ...FUTURES_FINAL_FIELDS].map((k) => [k, f[k] ?? null])),
    at: (day, f) => Date.parse(f.asOf || ""),
    fields: (day, data) => ({ asOf: new Date(`${day}T${futuresCloseLabel(futuresSession(day, data.contractMonth))}:00+08:00`).toISOString(), ...data }),
    gaps: (f) => FUTURES_FINAL_FIELDS.filter((k) => f[k] == null),
  },
  breadthTwse: breadthFinal("twse", "twse-mi-index-ms", "mi_index_ms", MS_URL, parseTwseBreadthClose, true),
  breadthTpex: breadthFinal("tpex", "tpex-highlight", "tpex_highlight", TPEX_HIGHLIGHT_URL, parseTpexBreadthClose, false),
};
const FINAL_KEYS = Object.keys(FINAL);

/** final 裡這個來源的值：漲跌家數存在 final.breadth.<市場>，其他直接是 final.<key>。 */
const finalGet = (final, key) => {
  const path = FINAL[key].path;
  return path ? final?.[path[0]]?.[path[1]] : final?.[key];
};
const finalSet = (final, key, block) => {
  const path = FINAL[key].path;
  return path ? { ...(final || {}), [path[0]]: { ...(final?.[path[0]] || {}), [path[1]]: block } } : { ...(final || {}), [key]: block };
};

/** final 裡有沒有可用的收盤值（只記了失敗原因的不算）。 */
const hasFinalValue = (key, f) => FINAL[key].has(f);

const FINAL_META = ["fetchedAt", "status", "error", "missing"];
const finalData = (f) => JSON.stringify(Object.entries(f || {}).filter(([k]) => !FINAL_META.includes(k)));
const finalMeta = (f) => JSON.stringify([f?.status, f?.error, f?.missing]);

/**
 * 收盤對照用的類股名冊：今天盤中狀態表＋KV 裡最近一份前一交易日的官方清單與代碼對照（sectorNames）。
 * 名稱與代碼的對齊、去重都在 sectorRoster。
 */
async function sectorRosterFor(env, day, intraday) {
  for (let i = 1; i <= KV_LOOKBACK_DAYS; i++) {
    const d = shiftDay(day, -i);
    if (isWeekend(d)) continue;
    const prev = await readJson(env, DAILY_PREFIX + d);
    const items = prev?.final?.sectors?.items;
    if (!items || !Object.keys(items).length) continue;
    return sectorRoster(intraday?.market?.sectors, { names: Object.keys(items), codes: prev.sectorNames || {} });
  }
  return sectorRoster(intraday?.market?.sectors);
}

/**
 * 收盤後（14:00 與 15:00–19:30 每 30 分）：盤中補建的行事曆／前 5 日／權重落到 market-daily；
 * 每個收盤來源各自重試到定案。抓到的報表跟已存的逐欄合併，缺列、缺欄就標 partial 繼續補；
 * 抓不到就保留已有的值、記下原因。寫入受 CLOSE_WRITE_BUDGET 限制：有新資料才寫並保留最後一次，
 * 沒寫到的變動在 19:30 收尾時一起寫。
 */
export async function fillMarketClose(env, deps = {}) {
  deps = withRunCalendar(deps);
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  const p = taipeiParts(now);
  if (p.weekday === 0 || p.weekday === 6) return { ok: true, skipped: "weekend" };
  if (p.minuteOfDay < CLOSE_MINUTE) return { ok: true, skipped: "before_close" };
  const stored = await readDaily(env, p.day);
  if (!stored) return KV_READ_FAILED;
  const intraday = await readJson(env, INTRADAY_PREFIX + p.day);
  const doc = withPrep(stored, intraday?.market?.prep || null, p.day);
  // dirty：doc 跟 KV 不一樣；fresh：這一輪拿到新資料（收盤值或行事曆結果），才值得用掉一次寫入。
  let dirty = ["calendar", "prev5", "weights", "breadthCodes"].some((k) => doc[k] !== stored[k]);
  let fresh = false;
  if (doc.calendar?.closed == null) {
    const cal = await deps.runCalendar(p.day);
    if (cal?.closed != null) {
      doc.calendar = { closed: cal.closed, reason: cal.reason || null, source: cal.source || null, checkedAt: now.toISOString() };
      dirty = fresh = true;
    }
  }
  const used = stored.closeWrites || 0;
  const save = async (result, complete) => {
    const allowed = p.minuteOfDay >= LAST_CLOSE_RUN || (fresh && (complete || used < CLOSE_WRITE_BUDGET - 1));
    const write = dirty && used < CLOSE_WRITE_BUDGET && allowed;
    if (write) {
      doc.closeWrites = used + 1;
      await writeDaily(env, doc);
    }
    return { ...result, wrote: write, ...(dirty && !write ? { deferred: true } : {}) };
  };
  if (doc.calendar?.closed === true) return save({ ok: true, skipped: "holiday" }, true);

  // 今天的代碼→名稱跟著這一天的任何一次寫入落地（不單獨用掉寫入），隔天的名冊才對得回代碼。
  const names = { ...(doc.sectorNames || {}), ...sectorNameMap(intraday?.market?.sectors) };
  if (Object.keys(names).length && JSON.stringify(names) !== JSON.stringify(doc.sectorNames || {})) {
    doc.sectorNames = names;
    dirty = true;
  }
  const known = await sectorRosterFor(env, p.day, intraday);
  const gapsOf = (key, f) => (FINAL[key].has(f) ? FINAL[key].gaps(f, known) : ["no_data"]);
  const todo = FINAL_KEYS.filter((k) => gapsOf(k, finalGet(doc.final, k)).length);
  if (!todo.length) return save({ ok: true, skipped: "already_filled" }, true);
  const fetchImpl = deps.fetchImpl || fetch;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const fetchedAt = now.toISOString();
  const result = { ok: true, filled: [], partial: {}, pending: [], errors: {} };
  let rwdHit = false;
  for (const key of todo) {
    const src = FINAL[key];
    // MI_5MINS、MI_INDEX（IND／MS）都是證交所 rwd，連打會被暫時封鎖，同一輪第二個起先間隔。
    if (src.rwd) {
      if (rwdHit) await sleep(TWSE_GAP_MS);
      rwdHit = true;
    }
    const kept = finalGet(doc.final, key);
    const got = await src.fetch(p.day, fetchImpl);
    if (got.noData) { result.pending.push(key); continue; }
    if (got.error) {
      result.errors[key] = got.error;
      if (kept?.error !== got.error) {
        doc.final = finalSet(doc.final, key, { ...(kept || { source: src.source, status: "stale" }), fetchedAt, error: got.error });
        dirty = true;
      }
      continue;
    }
    const merged = src.fields(p.day, src.merge(src.has(kept) ? kept : null, got.data));
    // 合併後缺得比已存的多（例如較新的分鐘缺金額）或來源時間倒退：保留已存的資料，只更新抓取時間與缺項。
    const verdict = src.has(kept)
      ? judgeCandidate({ at: src.at(p.day, kept), missing: gapsOf(key, kept).length }, { at: src.at(p.day, merged), missing: gapsOf(key, merged).length })
      : "take";
    const block = { source: src.source, fetchedAt, status: "ok", ...(verdict === "take" || verdict === "same" ? merged : src.fields(p.day, src.data(kept))) };
    const missing = gapsOf(key, block);
    if (missing.length) Object.assign(block, { status: "partial", missing, error: `${src.prefix}_incomplete:${missing.join(",")}` });
    const newData = finalData(block) !== finalData(kept);
    if (newData || finalMeta(block) !== finalMeta(kept)) {
      doc.final = finalSet(doc.final, key, block);
      dirty = true;
      fresh ||= newData;
    }
    if (missing.length) result.partial[key] = missing;
    else result.filled.push(key);
  }
  if (Object.keys(result.errors).length) result.ok = false;
  if (result.filled.includes("twse")) result.cumValueMillion = doc.final.twse.cumValueMillion;
  for (const k of ["partial", "errors"]) if (!Object.keys(result[k]).length) delete result[k];
  for (const k of ["filled", "pending"]) if (!result[k].length) delete result[k];
  return save(result, FINAL_KEYS.every((k) => !gapsOf(k, finalGet(doc.final, k)).length));
}

// ── 讀取（MCP 工具；只讀 KV）──────────────────────────────────

function holidayFromDaily(daily, day) {
  if (daily?.day !== day || !daily.calendar) return { closed: null, reason: null, source: null };
  return daily.calendar;
}

const MARKETS = ["twse", "tpex"];
const hasQuote = (block) => Number.isFinite(Date.parse(block?.asOf || ""));

const BREADTH_KEYS = { twse: "breadthTwse", tpex: "breadthTpex" };

/**
 * 漲跌家數上市、上櫃共用 intraday 的 market.breadth，但各自往回找：一個市場今天沒有家數，
 * 不能因為另一個市場有值就停止往回查。今天這個市場有摘要卻沒有家數（整個市場失敗、清單讀不到）算失敗，
 * 退回的舊值才會標 stale 並帶原因。
 */
function breadthLookup(market) {
  const key = BREADTH_KEYS[market];
  return {
    pick: (m) => m?.breadth,
    has: (b) => Number.isFinite(b?.[market]?.up),
    failure(b) {
      const s = b?.[market];
      const error = s?.error || s?.reason || b?.reason;
      if (!error) return null;
      return { error, fetchedAt: s?.fetchedAt || b?.fetchedAt || null, ...(s?.failedBatches ? { failedBatches: s.failedBatches } : {}) };
    },
    final: (d) => hasFinalValue(key, finalGet(d?.final, key)),
  };
}

// 每一區「有值」與「收盤定案」的判斷；權重沒有收盤來源。
// pick：從 intraday 的 market 取這一區的區塊（預設 market[key]）；failure：區塊沒有值時算不算失敗（預設看 error）。
const LOOKUP = {
  twse: { has: hasQuote, final: (d) => usableFinal(d, "twse") },
  tpex: { has: hasQuote, final: (d) => usableFinal(d, "tpex") },
  sectors: { has: hasSectorValue, final: (d) => hasFinalValue("sectors", d?.final?.sectors) },
  weights: { has: (b) => b?.items?.length > 0, final: () => false },
  futures: { has: (b) => b?.price > 0, final: (d) => hasFinalValue("futures", d?.final?.futures) },
  breadthTwse: breadthLookup("twse"),
  breadthTpex: breadthLookup("tpex"),
};
const LOOKUP_KEYS = Object.keys(LOOKUP);

/**
 * 今天盤中還沒有值（09:00 前根本還沒有 intraday）時，台指期改看盤前寫在 market-daily 的 preOpen.futures。
 * 盤中那一分鐘失敗時沿用盤前的值、標 stale 並帶這次失敗。preOpenCache 讓讀取端放寬到盤前的寫入間隔。
 */
function withPreOpenCache(k, block, todayDaily, today) {
  const early = k === "futures" && todayDaily?.day === today ? todayDaily.preOpen?.futures : null;
  if (!early || LOOKUP[k].has(block)) return block;
  if (!LOOKUP[k].has(early)) return block || early;
  const cached = { ...early, preOpenCache: true };
  return block?.error ? { ...cached, status: "stale", error: block.error, fetchedAt: block.fetchedAt || cached.fetchedAt } : cached;
}

/**
 * 每一區各自往回找最近一次有值的區塊。當天第一次 MIS 就失敗時，intraday 裡只有 { error }，
 * 不能擋住前一交易日的值；這時帶回前一交易日的值，並附上較新那次失敗（failure）。
 * intraday:<day> 只留 36 小時；過期後退到 market-daily 收盤補的 final（留 10 天），連假後也找得到最後一個交易日。
 * 今天的區塊沒有值也沒有 error（例如權重還沒算好只有 reason）時另外帶回 pending，讓讀取端說明原因。
 */
async function latestMarkets(env, today, todayDaily, todayIntraday, todayError = null) {
  const found = {};
  // 今天的 intraday 暫時讀不到：每一區都帶這次失敗，退回的舊值才會標 stale 並說明原因。
  const failure = todayError ? Object.fromEntries(LOOKUP_KEYS.map((k) => [k, { error: todayError, fetchedAt: null }])) : {};
  const pending = {};
  const intradays = new Map([[today, todayIntraday]]);
  const dailies = new Map([[today, todayDaily]]);
  const dailyOf = async (day) => {
    if (!dailies.has(day)) dailies.set(day, withPrep(await readJson(env, DAILY_PREFIX + day), intradays.get(day)?.market?.prep, day));
    return dailies.get(day);
  };
  for (let i = 0; i < KV_LOOKBACK_DAYS && LOOKUP_KEYS.some((k) => !found[k]); i++) {
    const day = shiftDay(today, -i);
    if (isWeekend(day)) continue;
    if (!intradays.has(day)) intradays.set(day, await readJson(env, INTRADAY_PREFIX + day));
    const market = intradays.get(day)?.market;
    for (const k of LOOKUP_KEYS) {
      if (found[k]) continue;
      const raw = LOOKUP[k].pick ? LOOKUP[k].pick(market) : market?.[k];
      const block = day === today ? withPreOpenCache(k, raw, todayDaily, today) : raw;
      const failed = LOOKUP[k].failure ? LOOKUP[k].failure(block) : block?.error ? { error: block.error, fetchedAt: block.fetchedAt || null } : null;
      if (LOOKUP[k].has(block)) found[k] = { day, block };
      else if (failed && !failure[k]) failure[k] = failed;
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

/**
 * 退回前一交易日的資料時，看的是「今天該不該有資料」：
 * - 今天確定休市（含週末）：前一交易日就是最新值 → closed；今天抓過失敗的原因照附。
 * - 今天確定開市、已過該區塊的開盤時間：今天的資料沒抓到 → stale，附今天的失敗原因，沒有就附 no_data_today；
 *   收盤後也一樣，不會因為過了收盤就變成 closed。開盤前前一日本來就是最新的 → closed。
 * - 行事曆不明：分不出休市還是沒抓到，時段內或有失敗紀錄才 stale。
 * session 照各區塊自己的時段：股票／指數 "open"（09:00 起）、台指期看 futuresSession（08:45 起）。
 * 回傳 { status, error }。
 */
function pastDayStatus(state, now, failure, session = "open") {
  const error = failure?.error || null;
  if (state.marketDay === false) return { status: "closed", error };
  if (state.marketDay === true) {
    if (taipeiParts(now).minuteOfDay < sessionOpenMinute(session)) return { status: "closed", error };
    return { status: "stale", error: error || "no_data_today" };
  }
  return { status: failure || isLiveSession(state, now, session) ? "stale" : "closed", error };
}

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

/**
 * 收盤報表不完整或抓不到：沒有官方金額，標 partial 並帶原因。看的是資料所屬那天：
 * 今天的資料盤中還在累積，收盤後才揭露；過去日期的資料已經定型，不管現在是什麼時段都揭露。
 */
function closeFillStatus(daily, day, marketKey, state, now) {
  const raw = daily?.day === day ? daily.final?.[marketKey] : null;
  if (!raw?.error || (day === state.today && isLiveSession(state, now))) return null;
  return { status: "partial", error: raw.error };
}

// 時間判斷出 closed 時，報表不完整要改成 partial；stale／suspect 本身已經不是 closed，保留。
const withCloseFill = (timeBase, closeFill) => (closeFill && timeBase === "closed" ? closeFill.status : timeBase);

function turnoverSummary(marketKey, block, day, daily, state, now, failure = null) {
  const { final } = pickTurnover(daily, day, marketKey, block);
  const closeFill = closeFillStatus(daily, day, marketKey, state, now);
  const past = day !== state.today ? pastDayStatus(state, now, failure) : null;
  const timeBase = past ? past.status : final ? "closed" : freshness(block, state, now);
  // 退回前一日時 error 說的是今天為什麼沒資料；今天的資料則照舊看抓取失敗。
  const dayError = past ? past.error : failure?.error || null;
  const base = withCloseFill(timeBase, closeFill);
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
    ...(dayError ? { error: dayError } : !final && block.error ? { error: block.error } : closeFill ? { error: closeFill.error } : {}),
    // 今天沒資料的原因佔了 error 時，那天報表不完整的原因另外列，不被蓋掉。
    ...(closeFill && dayError && dayError !== closeFill.error ? { closeFillError: closeFill.error } : {}),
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
    // 今天只剩收盤報表（指數那份過期或沒抓到）：盤中或有失敗才 stale；其餘看今天該不該有資料。
    const st = day === state.today
      ? { status: failure || isLiveSession(state, now) ? "stale" : "closed", error: failure?.error || null }
      : pastDayStatus(state, now, failure);
    return {
      source: null, asOf: null, fetchedAt: null,
      status: st.status,
      ...(st.error ? { error: st.error } : {}),
      day,
      reason: day ? "index_cache_expired" : "no_cached_data",
      turnover: day ? turnoverSummary(marketKey, null, day, daily, state, now, failure) : null,
    };
  }
  const past = day === state.today ? null : pastDayStatus(state, now, failure);
  const status = past ? past.status : freshness(block, state, now);
  const error = past ? past.error || block.error : failure?.error || block.error;
  return {
    source: block.source,
    asOf: block.asOf || null,
    fetchedAt: failure?.fetchedAt || block.fetchedAt || null,
    status,
    ...(error ? { error } : {}),
    ...(block.missing?.length ? { missing: block.missing } : {}),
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

function missingBlock(day, state, now, extra = {}, session = "open") {
  return {
    source: null, asOf: null, fetchedAt: null,
    status: pastDayStatus(state, now, null, session).status,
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
 * 收盤後的逐筆狀態：保留舊值附 error 的是 stale，缺欄位沿用的是 partial，其餘才是 closed。
 */
const closedItemStatus = (it) => (it.error ? "stale" : it.status === "partial" ? "partial" : "closed");

/**
 * 逐筆狀態（時段內：有 error 或來源時間太舊就是 stale；缺欄位沿用舊值的是 partial；收盤後見 closedItemStatus）再彙總：
 * 整塊是 stale／suspect 就照整塊；全部過期 stale；有任何一筆不齊、或有解析失敗卻沒有舊值的項目（itemErrors），
 * 整塊就是 partial，過期的列在 staleCodes。
 */
function rollupItems(blockStatus, items, state, now, itemErrors = null) {
  const closed = blockStatus === "closed";
  const marked = items.map((it) => ({ ...it, status: closed ? closedItemStatus(it) : freshness(it, state, now) }));
  // 整塊 stale／suspect：時段外 freshness 會回 closed，逐筆跟著整塊，不顯示成正常收盤。
  if (!["ok", "partial", "closed"].includes(blockStatus)) return { status: blockStatus, items: marked.map((it) => (it.status === "closed" ? { ...it, status: blockStatus } : it)) };
  const errorsOut = itemErrors && Object.keys(itemErrors).length ? { itemErrors } : {};
  const staleCodes = marked.filter((it) => it.status === "stale" || it.status === "suspect").map((it) => it.code);
  if (staleCodes.length && staleCodes.length === marked.length) return { status: "stale", staleCodes, ...errorsOut, items: marked };
  const settled = closed ? "closed" : "ok";
  if (blockStatus !== "partial" && !errorsOut.itemErrors && marked.every((it) => it.status === settled)) return { status: settled, items: marked };
  return { status: "partial", ...(staleCodes.length ? { staleCodes } : {}), ...errorsOut, items: marked };
}

/**
 * 類股／權值股／期貨退回前一交易日（或連一筆都沒有）時，跟指數一樣照 pastDayStatus：
 * 盤中、或今天抓過卻失敗就是 stale，整塊與逐筆一起改，並帶上今天那次失敗。
 * 前一交易日的收盤定案仍標 finalized: true（那天的值確實定案），但 status 不能是 closed，
 * 否則開盤後只剩昨日快取時看起來像今天正常收盤。
 */
function asOfToday(out, { day, failure }, state, now, session = "open") {
  if (day === state.today) return out;
  const { status, error } = pastDayStatus(state, now, failure, session);
  if (status !== "stale") return out;
  const { staleCodes, ...rest } = out;
  return {
    ...rest,
    status,
    ...(error ? { error } : {}),
    ...(failure?.fetchedAt ? { fetchedAt: failure.fetchedAt } : {}),
    ...(out.items ? { items: out.items.map((it) => ({ ...it, status })) } : {}),
  };
}

/**
 * 盤中用 MIS，逐檔判斷 freshness。收盤後逐檔換成 MI_INDEX 官方收盤值；每一檔照自己的欄位標：
 *   - 收盤價、漲跌、漲跌幅來自 MI_INDEX（source／asOf 是官方的）。官方列缺漲跌時，用官方收盤價與昨收重算
 *     （列在 computed），不沿用盤中漲跌——盤中漲跌可能跟收盤價方向相反。
 *   - 昨收、開高低 MI_INDEX 沒有，用盤中最後一筆（intraday.fields 列出來源與時間）。盤中最後一筆早於 13:30、
 *     該檔盤中有 error，或這幾欄缺值，開高低就不一定是全日值。
 * 只有官方三欄齊、盤中四欄齊且是 13:30 之後的值，該檔才 finalized／closed；否則 partial 並列出原因。
 * 整塊要每一檔都定案、且官方報表沒有缺列缺漲跌（final.missing）才 finalized。
 * 合併取盤中與官方的聯集：官方有、盤中沒有的類股照官方值補上，沒有昨收與開高低，所以是 partial。
 */
const SECTOR_INTRADAY_FIELDS = ["prevClose", "open", "high", "low"];
const SECTOR_OFFICIAL_FIELDS = ["change", "changePct"];

/** 收盤定案的讀取：有值的才當定案；只記了失敗原因、或欄位不齊的，回 pending 說明。 */
function finalOf(key, daily, day) {
  const raw = daily?.day === day ? finalGet(daily.final, key) : null;
  if (!raw) return { final: null, pendingReason: FINAL_PENDING[key], pendingError: null };
  if (!hasFinalValue(key, raw)) return { final: null, pendingReason: FINAL_PENDING[key], pendingError: raw.error || null };
  return { final: raw, pendingReason: null, pendingError: null };
}

function closedSectorItem(it, f, final, block, day) {
  const official = { price: f.close, change: f.change ?? null, changePct: f.changePct ?? null };
  const fromIntraday = Object.fromEntries(SECTOR_INTRADAY_FIELDS.map((k) => [k, it?.[k] ?? null]));
  const computed = [];
  // 昨收盤中沒有：用官方收盤價 − 官方漲跌推回。
  if (fromIntraday.prevClose == null && f.close > 0 && f.change != null) {
    fromIntraday.prevClose = Math.round((f.close - f.change) * 100) / 100;
    computed.push("prevClose");
  }
  // 官方漲跌缺：用官方收盤價與昨收重算，不沿用盤中漲跌（方向可能跟收盤價相反）。
  const re = f.close > 0 && fromIntraday.prevClose > 0 ? priceChange(f.close, fromIntraday.prevClose) : null;
  for (const k of SECTOR_OFFICIAL_FIELDS) {
    if (official[k] == null && re?.[k] != null) { official[k] = re[k]; computed.push(k); }
  }
  const values = { ...official, ...fromIntraday };
  // missing：官方報表沒給的欄位（即使已重算）＋最後仍沒有值的欄位。
  const missing = [...new Set([...SECTOR_OFFICIAL_FIELDS.filter((k) => f[k] == null), ...Object.keys(values).filter((k) => values[k] == null)])];
  const notes = [];
  const recomputed = computed.filter((k) => k !== "prevClose");
  if (recomputed.length) notes.push(`證交所 MI_INDEX 這一列沒有${recomputed.join("、")}，用官方收盤價與昨收重算。`);
  if (!it) notes.push("盤中沒有這一檔，開高低沒有來源。");
  else {
    const at = Date.parse(it.asOf || "");
    const p = Number.isFinite(at) ? taipeiParts(new Date(at)) : null;
    if (it.missing?.length) notes.push(`盤中最後一筆缺 ${it.missing.join("、")}，是沿用更早的值。`);
    if (it.error) notes.push(`盤中最後一次抓取失敗（${it.error}），昨收與開高低是更早的值。`);
    else if (!p || p.day !== day || p.minuteOfDay < CLOSE_MINUTE) notes.push(`盤中最後一筆是 ${p ? p.label : "未知時間"}，早於 13:30，開高低不一定是全日值。`);
  }
  const done = !missing.length && !notes.length;
  const intradayFields = SECTOR_INTRADAY_FIELDS.filter((k) => it?.[k] != null);
  return {
    code: it?.code ?? null, name: it?.name ?? null, source: final.source, asOf: final.asOf,
    status: done ? "closed" : "partial", finalized: done,
    price: values.price, prevClose: values.prevClose, change: values.change, changePct: values.changePct,
    open: values.open, high: values.high, low: values.low,
    officialFields: ["price", ...SECTOR_OFFICIAL_FIELDS.filter((k) => f[k] != null)],
    ...(computed.length ? { computed } : {}),
    ...(intradayFields.length ? { intraday: { source: block.source, asOf: it.asOf, fields: intradayFields } } : {}),
    ...(missing.length ? { missing } : {}),
    ...(notes.length ? { note: notes.join("") } : {}),
  };
}

function sectorsBlock(block, day, daily, state, now) {
  const { final, pendingReason, pendingError } = finalOf("sectors", daily, day);
  const items = sectorItems(block);
  const itemErrors = sectorErrors(block);
  if (!items.length && !final) {
    return missingBlock(day, state, now, { items: [], ...(block?.error || pendingError ? { error: block?.error || pendingError } : {}), ...(itemErrors ? { itemErrors } : {}) });
  }
  const live = items.length && day === state.today ? freshness(block, state, now) : "closed";
  if (live !== "closed") return { ...blockMeta(block, live), day, ...rollupItems(live, items, state, now, itemErrors) };
  // 收盤後沒有官方值：逐檔是盤中最後一筆，都不算定案。
  const unofficial = (it) => ({ ...it, source: block.source, status: it.error ? "stale" : "partial", finalized: false });
  if (!final) {
    return {
      ...blockMeta(block, "partial"), ...(pendingError ? { error: pendingError } : {}),
      day, finalized: false, finalReason: pendingReason,
      ...(itemErrors ? { itemErrors } : {}),
      items: items.map(unofficial),
    };
  }
  // 名冊（含只失敗過、沒有值的代碼）逐檔對官方列；官方多出來的列照樣列出。
  const roster = sectorRoster(block);
  const byCode = new Map(items.map((it) => [it.code, it]));
  const merged = [];
  const seen = new Set();
  for (const { code, name } of roster) {
    const it = byCode.get(code);
    const f = name ? final.items[name] : null;
    if (f) { merged.push({ ...closedSectorItem(it, f, final, block, day), code, name }); seen.add(name); }
    else if (it) merged.push(unofficial(it));
  }
  for (const [name, f] of Object.entries(final.items)) if (!seen.has(name)) merged.push({ ...closedSectorItem(null, f, final, block, day), name });
  const pending = merged.filter((it) => it.source !== final.source);
  const partial = merged.filter((it) => it.source === final.source && !it.finalized);
  // 名冊裡 MI_INDEX 沒有列、或有列但漲跌缺值（final.missing）：有的收盤價照用，整塊 partial，等排程補齊。
  // 收盤補抓時已連前一日清單一起算進 final.missing，讀取端再用今天的名冊對一次。
  const absent = sectorGaps(final.items, roster).filter((name) => !final.items[name]);
  const lacking = [...new Set([...(final.missing || []), ...absent])];
  const incomplete = lacking.length ? `證交所 MI_INDEX 還缺 ${lacking.join("、")} 的收盤列或漲跌，排程會再補。` : null;
  if (!pending.length && !partial.length && !incomplete) return { ...blockMeta(final, "closed"), day, finalized: true, items: merged };
  const notes = [
    pending.length ? `證交所 MI_INDEX 沒有 ${pending.map((it) => it.name).join("、")} 的收盤值，這幾檔是盤中最後一筆（finalized false）。` : null,
    partial.length ? `${partial.map((it) => it.name).join("、")} 有欄位不是官方值或缺值，看各檔 note／missing。` : null,
    incomplete,
  ].filter(Boolean);
  return { ...blockMeta(final, "partial"), day, finalized: false, finalReason: notes.join(""), items: merged };
}

function weightsBlock(block, day, state, now) {
  const base = { method: "estimate", note: WEIGHTS_NOTE };
  if (!block) return missingBlock(day, state, now, { ...base, items: [] });
  // 權重沒有收盤來源：收盤前最後一次失敗（保留更早的估算附 error），收盤後也是 stale，不是 closed。
  const fresh = day === state.today ? freshness(block, state, now) : "closed";
  const live = fresh === "closed" && block.error ? "stale" : fresh;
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

/**
 * 台指期照自己的日盤時段判斷 freshness：一般日 08:45–13:45，13:30 股票收盤後期貨仍在收，
 * 這段時間停更或失敗要看得到 stale；到期合約最後交易日 13:30 就收，之後是正常收盤。
 */
function futuresBlock(block, day, daily, state, now, twse) {
  const { final, pendingReason, pendingError } = finalOf("futures", daily, day);
  if (!block?.price && !final) return missingBlock(day, state, now, pendingError ? { error: pendingError } : {}, futuresSession(state.today));
  const session = futuresSession(day, final?.contractMonth || block?.contractMonth || null);
  const closeTime = futuresCloseLabel(session);
  const contract = { ...contractFields(block?.contractMonth, block?.contract ?? null, block?.name ?? null, day), closeTime };
  const staleAfter = block?.preOpenCache ? { staleAfterMs: PRE_OPEN_STALE_MS } : {};
  const live = block?.price && day === state.today ? freshness(block, state, now, { session, ...staleAfter }) : "closed";
  const intraday = block?.price
    ? {
      price: block.price, prevSettle: block.prevSettle ?? null, change: block.change ?? null, changePct: block.changePct ?? null,
      high: block.high ?? null, low: block.low ?? null, indexPrice: block.indexPrice ?? null, indexAsOf: block.indexAsOf ?? null,
      basis: block.basis ?? null, basisPct: block.basisPct ?? null, basisReason: block.basisReason ?? null,
    }
    : null;
  const missingNote = block?.missing?.length ? { missing: block.missing } : {};
  if (live !== "closed") return { ...blockMeta(block, live), ...missingNote, day, ...contract, ...intraday };
  if (!final) {
    return {
      ...blockMeta(block, "partial"), ...(pendingError ? { error: pendingError } : {}),
      day, ...contract, finalized: false, finalReason: pendingReason, ...intraday,
    };
  }
  const index = closingIndex(twse, day);
  // 定案以日報的合約為準；換月時盤中快取可能是另一個合約，名稱與昨結算只在同一合約時沿用。
  const sameContract = block?.contractMonth === final.contractMonth;
  // 昨結算日報沒有：同一合約用盤中的 y，換月時用日報的收盤價 − 漲跌推回（computed）。
  // 日報缺漲跌：用日報收盤價與昨結算重算（computed），不沿用盤中漲跌——盤中漲跌可能跟收盤價方向相反。
  // 日報缺高低：用同一合約盤中最後一筆（intraday.fields）。不管哪種，日報缺欄位（final.missing）就整塊 partial、不算定案。
  const fromIntraday = [];
  const computed = [];
  let prevSettle = sameContract ? block?.prevSettle ?? null : null;
  if (prevSettle != null) fromIntraday.push("prevSettle");
  else if (final.change != null) { prevSettle = Math.round((final.price - final.change) * 100) / 100; computed.push("prevSettle"); }
  const re = prevSettle > 0 ? priceChange(final.price, prevSettle) : null;
  const recompute = (k) => {
    if (final[k] != null) return final[k];
    if (re?.[k] != null) { computed.push(k); return re[k]; }
    return null;
  };
  const fill = (k) => {
    if (final[k] != null) return final[k];
    const v = sameContract ? block?.[k] ?? null : null;
    if (v != null) fromIntraday.push(k);
    return v;
  };
  const values = { change: recompute("change"), changePct: recompute("changePct"), open: final.open ?? null, high: fill("high"), low: fill("low") };
  const missing = [...new Set([...(final.missing || []), ...Object.keys(values).filter((k) => values[k] == null), ...(prevSettle == null ? ["prevSettle"] : [])])];
  const incomplete = missing.length > 0;
  return {
    ...blockMeta(final, incomplete ? "partial" : "closed"),
    day,
    ...contractFields(final.contractMonth, contractCodeOf(final.contractMonth), sameContract ? block.name ?? null : null, day),
    closeTime,
    finalized: !incomplete,
    ...(incomplete ? { missing, finalReason: `期交所日報缺 ${missing.join("、")}，${computed.some((k) => k !== "prevSettle") ? "漲跌先用收盤價與昨結算重算，" : ""}${fromIntraday.some((k) => k !== "prevSettle") ? "高低暫用盤中最後一筆，" : ""}排程會再補。` } : {}),
    price: final.price,
    prevSettle,
    ...values,
    ...(fromIntraday.length ? { intraday: { source: block.source, asOf: block.asOf ?? null, fields: fromIntraday } } : {}),
    ...(computed.length ? { computed } : {}),
    indexPrice: index.price,
    indexAsOf: index.price ? twse.asOf : null,
    ...basisOf(final.price, index.price),
    basisReason: index.reason,
    basisNote: session === "futures_last_day"
      ? "收盤基差：到期合約最後交易日收盤（13:30）− 加權指數收盤（13:30）。"
      : "收盤基差：期貨一般時段收盤（13:45）− 加權指數收盤（13:30）。",
  };
}

// 一輪 5 分鐘；來源時間連兩輪沒前進才算 stale。
const BREADTH_STALE_AFTER_MS = 12 * 60 * 1000;
const BREADTH_NOTE = "盤中是 MIS 個股報價分批統計（普通股：4 位數代號，上市約 11 批、上櫃約 9 批，每 5 分鐘一輪），windowStart～windowEnd 是這一輪各批 MIS 資料時間的最早與最晚，fetchedAt 是抓取時間；漲停／跌停以 MIS 的漲跌停價判斷，也算在上漲／下跌裡。收盤後換成證交所 MI_INDEX 與櫃買中心公布的家數（finalized true）。";

/**
 * 一個市場的家數。盤中與否一律照 isLiveSession（行事曆 unknown 時看時鐘），收盤後才標 closed。
 * 盤中：來源時間超過 12 分鐘沒前進就是 stale。收盤後：有官方家數就 closed／finalized；
 * 還沒有就沿用盤中最後一輪，標 partial 附 finalReason，但最後一輪的來源時間早於收盤前 12 分鐘時是 stale。
 */
function breadthMarket(market, { day, block, daily, failure }, state, now) {
  const live = block?.[market] || null;
  const hasLive = Number.isFinite(live?.up);
  const today = day === state.today;
  const liveSession = today && isLiveSession(state, now);
  const { final, pendingReason, pendingError } = day ? finalOf(BREADTH_KEYS[market], daily, day) : { final: null };
  const sourceMs = Date.parse(live?.asOf || "");
  if (liveSession && hasLive) {
    const old = !(now.getTime() - sourceMs <= BREADTH_STALE_AFTER_MS);
    return { ...live, status: old ? "stale" : live.status, day };
  }
  if (!liveSession && final) return { ...final, status: "closed", day, expected: live?.expected ?? null, finalized: true };
  if (!liveSession && hasLive) {
    const closeMs = Date.parse(`${day}T13:30:00+08:00`);
    const old = !(closeMs - sourceMs <= BREADTH_STALE_AFTER_MS);
    return {
      ...live,
      status: old || live.status === "stale" ? "stale" : "partial",
      day,
      finalized: false,
      finalReason: pendingReason,
      ...(pendingError ? { finalError: pendingError } : {}),
    };
  }
  return {
    source: block?.source ?? null,
    asOf: null,
    fetchedAt: live?.fetchedAt ?? block?.fetchedAt ?? failure?.fetchedAt ?? null,
    status: liveSession || (!day && isLiveSession(state, now)) ? "unavailable" : "closed",
    day: day || null,
    reason: live?.reason || live?.error || block?.reason || failure?.error || (block ? "first_round_in_progress" : "no_cached_data"),
    ...(live?.failedBatches || failure?.failedBatches ? { failedBatches: live?.failedBatches || failure.failedBatches } : {}),
  };
}

/** 上市、上櫃各自用自己的查找結果；退回前一交易日時跟其他區一樣：盤中或今天抓過卻失敗就是 stale。 */
function breadthBlock(markets, state, now) {
  const out = { note: BREADTH_NOTE };
  for (const m of MARKETS) {
    const look = markets[BREADTH_KEYS[m]];
    const b = breadthMarket(m, look, state, now);
    out[m] = look.day ? asOfToday(b, look, state, now) : b;
  }
  return out;
}

async function readContext(env, now) {
  const today = taipeiParts(now).day;
  const { value: todayIntraday, error } = await kvRead(env, INTRADAY_PREFIX + today);
  const todayDaily = withPrep(await readJson(env, DAILY_PREFIX + today), todayIntraday?.market?.prep, today);
  const state = marketState(now, holidayFromDaily(todayDaily, today));
  const markets = await latestMarkets(env, today, todayDaily, todayIntraday, error);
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
  if (sections.includes("futures")) out.futures = asOfToday(futuresBlock(fut.block, fut.day, fut.daily, state, now, markets.twse.block), fut, state, now, futuresSession(state.today));
  if (sections.includes("breadth")) out.breadth = breadthBlock(markets, state, now);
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

  const { value: intraday, error: intradayError } = await kvRead(env, INTRADAY_PREFIX + day);
  const todayPrep = day === today ? intraday?.market?.prep : (await readJson(env, INTRADAY_PREFIX + today))?.market?.prep;
  const todayDaily = withPrep(await readJson(env, DAILY_PREFIX + today), todayPrep, today);
  const state = marketState(now, holidayFromDaily(todayDaily, today));
  const daily = day === today ? todayDaily : withPrep(await readJson(env, DAILY_PREFIX + day), intraday?.market?.prep, day);
  const block = intraday?.market?.[market] || null;
  const { final, complete } = pickTurnover(daily, day, market, block);
  const closeFill = closeFillStatus(daily, day, market, state, now);

  // 收盤後完整的 MI_5MINS 是定案值，有就優先，量比、預估與 close 欄位才會一致；不完整時只在它比 MIS 新才用。
  const fromFinal = Boolean(final);
  const rows = fromFinal ? final.minutes.map(([t, lots, trades]) => [t, lots, trades]) : block?.turnover?.length ? block.turnover : null;
  const src = fromFinal ? final : block;
  if (!rows) {
    return {
      ok: true,
      found: false,
      day,
      market,
      ...(intradayError ? { error: intradayError } : block?.error ? { error: block.error, fetchedAt: block.fetchedAt || null } : {}),
      reason: intradayError ? "盤中成交量快取這次讀不到（KV 暫時失敗），稍後再查。" : day === today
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
  const timeBase = fromFinal || day !== today ? "closed" : freshness(block, state, now);
  const base = withCloseFill(timeBase, closeFill);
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
    ...(!fromFinal && block.error ? { error: block.error } : closeFill ? { error: closeFill.error } : {}),
    columns: SERIES_COLUMNS,
    series,
    prev5: prevDays.map((d) => {
      const full = d.minutes[d.minutes.length - 1];
      return { day: d.day, fullDayLots: full?.[1] ?? null, fullDayValueMillion: full?.[3] ?? null };
    }),
    comparisonDays: cmp.comparisonDays,
    volumeRatio: cmp.volumeRatio,
    projectedLots: cmp.projectedLots,
    close: complete ? { source: final.source, asOf: final.asOf, cumLots: final.cumLots, cumTrades: final.cumTrades, cumValueMillion: final.cumValueMillion } : null,
    comparisonReason: comparisonReason(market, market === "twse" && daily?.day === day ? daily.prev5?.twse : null, cmp.comparisonDays),
    note: "time 是累計到該分鐘為止；lots 單位是張（交易單位），金額單位百萬元。盤中 MIS 沒有成交金額。資料只供個人使用，不得轉散布。",
  };
}
