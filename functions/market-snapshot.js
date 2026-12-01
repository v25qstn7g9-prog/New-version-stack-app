/**
 * functions/market-snapshot.js — 大盤快照：排程寫 KV、MCP 工具只讀 KV。
 *
 * KV（health_kv）：
 *   intraday:<day>.market   盤中每分鐘那一次寫入裡順便帶（不增加寫入次數）：
 *                           { v, twse, tpex, sectors, weights, futures, prep? }
 *                           twse／tpex 含指數欄位與 turnover [[HH:MM, 張, 筆], ...]；
 *                           sectors 是以類股代碼為 key 的狀態表 { codes: { tNN: { name, value, error } } }（見 market-data.js）；
 *                           prep = 盤中補建的 { calendar, prev5, weights }，讀取時與 market-daily 合併
 *   market-daily:<day>      { v, day, calendar, prev5:{ twse, tpex }, weights, preOpen:{ twse, tpex, futures?, slot },
 *                             final:{ twse, sectors, futures }, sectorNames:{ tNN: 名稱 }, sectorRoster:[{ code, name }] }
 *                           sectorNames 是當天盤中看過的類股代碼→名稱，收盤時跟著寫，隔天對前日清單用；
 *                           sectorRoster 是收盤補抓解析好的類股名冊（今天狀態表＋前一日清單與對照），
 *                           補抓判斷定案與讀取端對官方列都用這一份
 *                           寫入次數（一天）：
 *                           - 08:00 準備（行事曆＋前 5 日＋權重）1 次；08:00 沒跑到時由第一個盤中排程補 1 次
 *                           - 08:30–08:59 盤前：MIS 每分鐘打，但每 5 分鐘一格最多寫 1 次（≤6 次），
 *                             前 5 日或權重不齊時的補抓也併在這幾次裡，不會單獨為它們寫；
 *                             08:45 台指期開盤後的期貨快取（preOpen.futures）也搭這幾次，09:00 起改由盤中排程寫 intraday
 *                           - 盤中 0 次：補建只寫進 intraday 那一次 put；唯一例外是盤前行事曆失敗、
 *                             盤中才查到休市，補記休市 1 次（recordMarketClosed）
 *                           - 收盤後（14:00、15:00–19:30 每 30 分）：盤中補建落地；MI_5MINS、MI_INDEX、期交所日報
 *                             各自重試到定案。最多 3 次（closeWrites 計數）：有新資料才寫、最後一次留給全部定案
 *                             或 19:30 收尾；失敗原因變了不單獨寫
 *                           一天最多 1＋6＋3 次；休市平日 1 次（盤前沒查到時改由盤中或收盤後補記，仍是 1 次）。
 *
 * 所有寫入都是「讀 KV → 合併 → 寫回」：讀取丟例外或內容壞掉時這次整個不寫（見 KvReadError），
 * 讀取端則回 unavailable＋error，不當成沒有資料。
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
  parseMisFutures, mergeFutures, pickFutures, basisOf, settlementDateOf, contractCodeOf, futuresSession, futuresCloseLabel,
} from "./market-data.js";

// worker.js 用字串比對分派；wrangler.jsonc 兩處 triggers 必須完全一樣。
// 台北 08:30–08:59 盤前
export const PRE_OPEN_CRON = "30-59 0 * * MON-FRI";
// 台北 15:00–19:30 每 30 分鐘，盤後資料
export const EVENING_CRON = "*/30 7-11 * * MON-FRI";

export const SNAPSHOT_SECTIONS = ["state", "index", "sectors", "weights", "futures"];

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
const WEIGHTS_TIMEOUT_MS = 15000;

const MI5_SOURCE = "twse-mi5mins";
const MI_INDEX_SOURCE = "twse-mi-index";
const TAIFEX_SOURCE = "taifex-daily-report";
const WEIGHTS_NOTE = "估算，不是證交所公布的數字：貢獻點數 ≈ 加權指數昨收 × 權重 × 個股漲跌幅；權重是前一交易日「已發行普通股數 × 收盤價 ÷ 上市普通股總市值」（證交所 openapi），只取市值前 10 大。";
const FINAL_PENDING = {
  sectors: "收盤後的證交所 MI_INDEX 還沒取得，數字是盤中最後一筆。",
  futures: "收盤後的期交所日報還沒取得，數字是盤中最後一筆。",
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

/**
 * KV 讀取失敗（get 丟例外、內容不是 JSON）和「沒有這個 key」是兩回事：失敗時舊值可能還在，
 * 排程拿空文件合併後寫回就會蓋掉它。readJson 只在 key 不存在時回 null，失敗一律丟 KvReadError；
 * 寫入路徑遇到就整次不寫，讀取端回 unavailable。
 */
export class KvReadError extends Error {
  constructor(key, cause) {
    super(`kv_read_failed:${key}: ${errText(cause)}`);
    this.name = "KvReadError";
    this.key = key;
  }
}

async function readJson(env, key) {
  let raw;
  try { raw = await env.health_kv.get(key); } catch (e) { throw new KvReadError(key, e); }
  if (raw == null || raw === "") return null;
  try { return JSON.parse(raw); } catch (e) { throw new KvReadError(key, e); }
}

function abortOnKvRead(e) {
  if (e instanceof KvReadError) return { ok: false, reason: "kv_read_failed", error: e.message, wrote: false };
  throw e;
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
 * 只比會影響下一次排程決策的欄位；fetchedAt 不算，免得每次重試都寫一樣的內容。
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
 * 權重 market-daily 沒有才用盤中補的。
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
 * 權值股名單：當天 market-daily 的 weights（08:00 算好），沒有就看盤中補建的 prep.weights。
 * 讀不到 KV（暫時失敗）和「還沒算好」要分開：前者帶 basisError，合併時保留上一次的估算。
 */
async function weightsBasis(env, today) {
  if (!env?.health_kv) return { basis: null };
  // 這裡只決定這一分鐘要抓哪幾檔，不寫 market-daily；讀不到就帶 basisError，由 mergeWeights 保留上一次的估算。
  const soft = (key) => readJson(env, key).then((value) => ({ value }), (e) => {
    if (!(e instanceof KvReadError)) throw e;
    return { value: null, error: "kv_read_failed" };
  });
  const daily = await soft(DAILY_PREFIX + today);
  const fromDaily = daily.value?.day === today && daily.value.weights?.pool?.length ? daily.value.weights : null;
  if (fromDaily) return { basis: fromDaily };
  const intraday = await soft(INTRADAY_PREFIX + today);
  const fromPrep = intraday.value?.market?.prep?.weights;
  if (fromPrep?.pool?.length) return { basis: fromPrep };
  return daily.error || intraday.error ? { basis: null, basisError: daily.error || intraday.error } : { basis: null };
}

/** 每分鐘一次：getStockInfo 一個批次（45 個 channel）＋ futures_side.txt，兩者並行。 */
export async function fetchMarketMinute(env, today, { fetchImpl = fetch } = {}) {
  const { basis, basisError } = await weightsBasis(env, today);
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
 * 台指期這一分鐘合併的舊值：盤中上一筆與盤前快取（market-daily 的 preOpen.futures）交給 pickFutures，
 * 以來源時間較新的為基底、缺欄用另一份補，再走 mergeFutures 的時間倒退拒絕與缺欄保留。
 * 不論哪一份先落地（08:59 那格可能晚於 09:00 的盤中寫入），較新的盤前值都不會被較舊的盤中值擋掉。
 * preOpen 讀不到（KV 失敗）時：盤中已有值就照盤中合併；盤中還沒有值就不知道舊值是什麼，
 * 這一分鐘不採用新報價，只記失敗，下一分鐘再讀。
 * early：{ futures: 盤前區塊或 null } 已讀到；{ unknown: true } 沒讀到。
 */
function futuresBase(prev, early) {
  if (early?.unknown) return prev?.price > 0 ? { base: prev } : { base: prev, blocked: true };
  return { base: pickFutures(prev, early?.futures).block };
}

/**
 * 權值股與基差都用「這一分鐘併好的大盤」：大盤沒有新值時它們不拿舊指數重算。
 * prep 是這一分鐘的盤中補建結果；沒有就沿用上一次的，收盤後由 fillMarketClose 落地。
 * early 是今天的盤前快取（見 futuresBase）；類股與權值股盤前沒有快取。
 */
export function mergeMarket(prev, parsed, now, prep = null, early = null) {
  const twse = mergeMarketMinute(prev?.twse, parsed?.twse, now);
  const keptPrep = prep || prev?.prep;
  const fut = futuresBase(prev?.futures, early);
  return {
    v: 1,
    twse,
    tpex: mergeMarketMinute(prev?.tpex, parsed?.tpex, now),
    sectors: mergeSectors(prev?.sectors, parsed?.sectors, now),
    weights: mergeWeights(prev?.weights, parsed?.weights, twse, now),
    futures: mergeFutures(fut.base, fut.blocked ? { error: "preopen_cache_unread" } : parsed?.futures, twse, now),
    ...(keptPrep ? { prep: keptPrep } : {}),
  };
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
  // 同一天稍早改用 OpenAPI 備援的日子，重算時要留著來源與當時 rwd 的失敗，不然下一次寫入就把它洗掉。
  const fallbackMeta = new Map();
  for (const d of existing?.days || []) {
    if (!completeMinutes(d?.minutes)) continue;
    known.set(d.day, d.minutes);
    if (d.fallbackFrom) fallbackMeta.set(d.day, { source: d.source, fallbackFrom: d.fallbackFrom });
  }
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
      if (known.has(day)) slots.push({ day, minutes: known.get(day), ...fallbackMeta.get(day) });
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
      // 備援成功也要留下 rwd 為什麼失敗與時間；備援也失敗時兩個原因都記。
      const fallback = completeOrError(await fetchMi5OpenApi(slot.day, now, fetchImpl));
      got = fallback.minutes
        ? { ...fallback, source: "twse-mi5mins-openapi", fallbackFrom: { error: got.error, fetchedAt: now.toISOString() } }
        : { error: `${got.error}；OpenAPI 備援 ${fallback.error || "no_data"}` };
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
    if (got.fallbackFrom) slot.fallbackFrom = got.fallbackFrom;
  }

  const days = slots.filter((s) => s.minutes).map(({ day, minutes, source, fallbackFrom }) => ({
    day, minutes, ...(source ? { source } : {}), ...(fallbackFrom ? { fallbackFrom } : {}),
  }));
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
 * 要寫回 market-daily 前的讀取。KV 讀不到時丟 KvReadError，呼叫端經 abortOnKvRead 這一輪不寫：
 * 拿空白文件寫回去會把已有的行事曆、前 5 日、權重、盤前試撮與收盤定案一起清掉。
 */
async function readDaily(env, day) {
  const value = await readJson(env, DAILY_PREFIX + day);
  return value?.day === day ? value : { v: 1, day };
}

/**
 * openapi 只有最近一個交易日，08:00 應該是前一交易日。basisDay 到今天之間只要有一天行事曆確定開盤，
 * 就是 openapi 停更；行事曆查不到的日子不當成開盤，連假（春節九天）後才不會誤拒。
 */
async function weightsBasisError(basisDay, today, closedStatus) {
  if (!(basisDay < today) || basisDay < shiftDay(today, -MAX_LOOKBACK_DAYS)) return `stock_day_all_date:${basisDay}`;
  for (let day = shiftDay(basisDay, 1); day < today; day = shiftDay(day, 1)) {
    if (isWeekend(day)) continue;
    const cal = await closedStatus(day).catch(() => ({ closed: null }));
    if (cal?.closed === false) return `stock_day_all_date:${basisDay}`;
  }
  return null;
}

async function prepareWeights(today, now, fetchImpl, closedStatus) {
  try {
    const [shares, dayAll] = await Promise.all([
      fetchText(SHARES_URL, { fetchImpl, timeoutMs: WEIGHTS_TIMEOUT_MS }),
      fetchJson(DAY_ALL_URL, { fetchImpl, timeoutMs: WEIGHTS_TIMEOUT_MS }),
    ]);
    const w = computeWeights(shares.text, dayAll.json);
    if (w.error) return w;
    const dateError = await weightsBasisError(w.basisDay, today, closedStatus);
    if (dateError) return { error: dateError };
    return { source: "twse-openapi", fetchedAt: now.toISOString(), status: "ok", ...w };
  } catch (e) {
    return { error: errText(e) };
  }
}

/**
 * 記今天的行事曆、補齊權重與前 5 日同時間；只改 doc，回傳要不要寫。
 * 權重補到了不算 changed：它只搭行事曆／前 5 日／盤前試撮本來就要的那次寫入，不單獨多寫。
 * 另外回 weightsAdded，盤中補建靠它把權重放進 prep，搭 intraday 那一次寫入。
 */
async function prepareDoc(env, doc, p, now, deps) {
  const cal = await deps.runCalendar(p.day);
  // 行事曆這次抓不到（null）時不蓋掉已知的結果，也省一次寫入。
  const calendarChanged = doc.calendar?.closed !== cal.closed && (cal.closed != null || !doc.calendar);
  if (calendarChanged) doc.calendar = { closed: cal.closed, reason: cal.reason || null, source: cal.source || null, checkedAt: now.toISOString() };
  if (cal.closed === true) return { changed: calendarChanged, skipped: "holiday" };

  const info = {};
  if (!doc.weights?.pool?.length) {
    const w = await prepareWeights(p.day, now, deps.fetchImpl || fetch, deps.runCalendar);
    info.weights = w.error ? { error: w.error } : { basisDay: w.basisDay, top: w.pool.slice(0, WEIGHT_TOP).map((x) => x.code) };
    if (!w.error) { doc.weights = w; info.weightsAdded = true; }
  }
  const prevTwse = doc.prev5?.twse;
  if (prev5Settled(prevTwse)) return { changed: calendarChanged, skipped: "already_prepared", ...info };
  let collected;
  try {
    collected = await collectPrev5(env, p.day, prevTwse, now, deps);
  } catch (e) {
    // 前幾天的 market-daily 讀不到：不知道哪些日子已完整，這次不動前 5 日，行事曆與權重照記。
    if (!(e instanceof KvReadError)) throw e;
    return { changed: calendarChanged, ...info, error: e.message };
  }
  const { block, fetches } = collected;
  Object.assign(info, { comparisonDays: block.comparisonDays, fetches, error: block.error || null });
  // block 已包含既有的完整天數；天數、缺日、失敗原因任一項變了就要存，下一次排程才不會重抓同一批日子。
  if (prevTwse && prev5Key(block) === prev5Key(prevTwse)) return { changed: calendarChanged, ...info };
  doc.prev5 = { twse: block, tpex: TPEX_PREV5 };
  return { changed: true, ...info };
}

export async function prepareMarketDaily(env, deps = {}) {
  deps = withRunCalendar(deps);
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  const p = taipeiParts(now);
  if (p.weekday === 0 || p.weekday === 6) return { ok: true, skipped: "weekend" };
  let doc;
  try { doc = await readDaily(env, p.day); } catch (e) { return abortOnKvRead(e); }
  const { changed, weightsAdded, ...info } = await prepareDoc(env, doc, p, now, deps);
  if (changed) await writeDaily(env, doc);
  return { ok: true, ...info, wrote: changed };
}

/**
 * 盤中排程每分鐘呼叫：今天的行事曆仍未知、前 5 日不齊或權重沒算好時補建（還沒有任何行事曆紀錄時每分鐘、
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
  const done = (d) => d?.calendar?.closed === true
    || (d?.calendar?.closed === false && prev5Settled(d.prev5?.twse) && d.weights?.pool?.length > 0);
  // 不回 prep：讀不到既有結果時從零重建的 prep 會被 withPrep 當成較新的值，蓋掉較完整的前 5 日。
  // market-daily 讀不到時也不知道盤前的期貨快取，early 標 unknown，由 mergeMarket 決定能不能承接。
  let daily;
  try { daily = await readJson(env, DAILY_PREFIX + p.day); } catch (e) { return { ...abortOnKvRead(e), early: { unknown: true } }; }
  // 盤前的台指期快取：盤中寫入端第一次合併要拿它當舊值（mergeMarket）。這裡本來就讀了 market-daily，不多一次讀取。
  const early = { futures: daily?.day === p.day ? daily.preOpen?.futures || null : null };
  if (done(daily)) return { ok: true, skipped: "already_prepared", early };
  let intraday;
  try { intraday = await readJson(env, INTRADAY_PREFIX + p.day); } catch (e) { return { ...abortOnKvRead(e), early }; }
  const doc = withPrep(daily, intraday?.market?.prep || null, p.day);
  if (done(doc)) return { ok: true, skipped: "already_prepared", early };
  if (doc.calendar && p.minuteOfDay % PREP_RETRY_EVERY !== 0) return { ok: true, skipped: "retry_later", early };
  const { changed, weightsAdded, ...info } = await prepareDoc(env, doc, p, now, deps);
  const prep = changed || weightsAdded
    ? { calendar: doc.calendar || null, prev5: doc.prev5 || null, ...(doc.weights ? { weights: doc.weights } : {}) }
    : null;
  return { ok: true, ...info, prep, early };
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
  try { doc = await readDaily(env, day); } catch (e) { return abortOnKvRead(e); }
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
  let doc;
  try { doc = await readDaily(env, p.day); } catch (e) { return abortOnKvRead(e); }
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
 * 收盤來源共用一套規則，之後加來源照這張表加：
 *   fetch  → { data } | { noData } | { error }
 *   merge  同一天同一列（分鐘／類股／合約）逐欄合併，新報表缺的欄位保留舊值，不整份替換
 *   fields 合併後的資料 → 存進 final 的欄位（含 asOf）
 *   data   已存的 final → merge 用的資料（不含 asOf、狀態等欄位）
 *   at     來源時間（ms），給 judgeCandidate 比新舊
 *   gaps   跟已知集合比還缺什麼；空陣列才算定案，否則之後的排程再補
 * 合併結果要再跟已存的比一次（judgeCandidate：時間倒退或缺項變多就不採用），合併不能讓資料變得更不完整。
 */
const FINAL = {
  twse: {
    source: MI5_SOURCE,
    prefix: "mi5",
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
    // roster：收盤補抓解析好的名冊（存在 market-daily.sectorRoster），讀取端也用同一份呼叫這裡。
    gaps: (f, roster) => sectorGaps(f.items, roster),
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
};
const FINAL_KEYS = Object.keys(FINAL);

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
  let stored, intraday;
  try {
    stored = await readDaily(env, p.day);
    intraday = await readJson(env, INTRADAY_PREFIX + p.day);
  } catch (e) {
    return abortOnKvRead(e);
  }
  const doc = withPrep(stored, intraday?.market?.prep || null, p.day);
  // dirty：doc 跟 KV 不一樣；fresh：這一輪拿到新資料（收盤值或行事曆結果），才值得用掉一次寫入。
  let dirty = doc.calendar !== stored.calendar || doc.prev5 !== stored.prev5 || doc.weights !== stored.weights;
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
  // 前幾天的名冊讀不到時不能拿較短的名冊重判定案，整輪不寫（這一輪的行事曆結果下一輪會再查）。
  let known;
  try { known = await sectorRosterFor(env, p.day, intraday); } catch (e) { return abortOnKvRead(e); }
  // 解析好的名冊存一份：讀取端用這同一份、同一個 FINAL.sectors.gaps 判斷還缺什麼，不各自重算。
  // 已有官方值時名冊會改變定案判斷，值得用掉一次寫入；只有失敗紀錄時搭別的寫入。
  if (known.length && JSON.stringify(known) !== JSON.stringify(doc.sectorRoster ?? null)) {
    doc.sectorRoster = known;
    dirty = true;
    fresh ||= FINAL.sectors.has(doc.final?.sectors);
  }
  const gapsOf = (key, f) => (FINAL[key].has(f) ? FINAL[key].gaps(f, known) : ["no_data"]);
  const todo = FINAL_KEYS.filter((k) => gapsOf(k, doc.final?.[k]).length);
  if (!todo.length) return save({ ok: true, skipped: "already_filled" }, true);
  const fetchImpl = deps.fetchImpl || fetch;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const fetchedAt = now.toISOString();
  const result = { ok: true, filled: [], partial: {}, pending: [], errors: {} };
  for (const key of todo) {
    const src = FINAL[key];
    // MI_5MINS 與 MI_INDEX 都是證交所 rwd，連打會被暫時封鎖。
    if (key === "sectors" && todo.includes("twse")) await sleep(TWSE_GAP_MS);
    const kept = doc.final?.[key];
    const got = await src.fetch(p.day, fetchImpl);
    if (got.noData) { result.pending.push(key); continue; }
    if (got.error) {
      result.errors[key] = got.error;
      if (kept?.error !== got.error) {
        doc.final = { ...(doc.final || {}), [key]: { ...(kept || { source: src.source, status: "stale" }), fetchedAt, error: got.error } };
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
      doc.final = { ...(doc.final || {}), [key]: block };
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
  return save(result, FINAL_KEYS.every((k) => !gapsOf(k, doc.final?.[k]).length));
}

// ── 讀取（MCP 工具；只讀 KV）──────────────────────────────────

function holidayFromDaily(daily, day) {
  if (daily?.day !== day || !daily.calendar) return { closed: null, reason: null, source: null };
  return daily.calendar;
}

const MARKETS = ["twse", "tpex"];
const hasQuote = (block) => Number.isFinite(Date.parse(block?.asOf || ""));

const fetchFailure = (b) => (b?.error ? { error: b.error, fetchedAt: b.fetchedAt || null } : null);

// 每一區「有值」與「收盤定案」的判斷；權重沒有收盤來源。
const LOOKUP = {
  twse: { has: hasQuote, final: (d) => usableFinal(d, "twse") },
  tpex: { has: hasQuote, final: (d) => usableFinal(d, "tpex") },
  sectors: { has: hasSectorValue, final: (d) => hasFinalValue("sectors", d?.final?.sectors) },
  weights: { has: (b) => b?.items?.length > 0, final: () => false },
  futures: { has: (b) => b?.price > 0, final: (d) => hasFinalValue("futures", d?.final?.futures) },
};
const LOOKUP_KEYS = Object.keys(LOOKUP);

// 收盤補抓只留下失敗原因、沒有值（例如 502）：這一天沒有資料，但失敗本身要讓讀取端看得到。
const closeFillFailure = (daily, key) => (daily?.final?.[key] && !LOOKUP[key].final(daily) ? fetchFailure(daily.final[key]) : null);

/**
 * 台指期讀取時，今天的盤中區塊與盤前快取（preOpen.futures）照寫入端同一個 pickFutures 選：來源時間較新的為基底、
 * 缺欄用另一份補。基底是盤前那份時標 preOpenCache，讀取端放寬到盤前的寫入間隔；
 * 盤中最後一次抓取失敗（block.error）照附，時段內就是 stale。
 */
function withPreOpenCache(k, block, todayDaily, today) {
  const early = k === "futures" && todayDaily?.day === today ? todayDaily.preOpen?.futures : null;
  if (!early) return block;
  const { block: picked, fromCached } = pickFutures(block, early);
  if (!fromCached) return picked;
  const cached = { ...picked, preOpenCache: true };
  return block?.error ? { ...cached, error: block.error, fetchedAt: block.fetchedAt || cached.fetchedAt } : cached;
}

/**
 * 讀取端每次請求共用一份 KV 讀取結果：各區塊往回找時會碰到同一批 key，同一個 key 只讀一次，
 * 讀取失敗也只記一次，依賴它的區塊拿到的是同一個錯誤。
 */
function kvReader(env) {
  const cache = new Map();
  return (key) => {
    if (!cache.has(key)) cache.set(key, readJson(env, key));
    return cache.get(key);
  };
}

const readDailyDoc = async (read, day) => withPrep(await read(DAILY_PREFIX + day), (await read(INTRADAY_PREFIX + day))?.market?.prep, day);

/**
 * 往回找這一區最近一次有值的區塊。當天第一次 MIS 就失敗時，intraday 裡只有 { error }，
 * 不能擋住前一交易日的值；這時帶回前一交易日的值，並附上跳過的日子裡最新的失敗：
 * failures.mis 是 MIS，failures.closeFill 是收盤補抓（final 只有錯誤、沒有值）。
 * intraday:<day> 只留 36 小時；過期後退到 market-daily 收盤補的 final（留 10 天），連假後也找得到最後一個交易日。
 * 各區塊各找各的：往回讀到壞掉的 key，不能拖垮今天就有值的其他區塊。
 * 今天的區塊沒有值也沒有 error（例如權重還沒算好只有 reason）時帶回它（found false），讓讀取端說明原因。
 */
async function latestBlock(read, k, today, todayDaily = null) {
  const failures = { mis: null, closeFill: null };
  let pending = null;
  for (let i = 0; i < KV_LOOKBACK_DAYS; i++) {
    const day = shiftDay(today, -i);
    if (isWeekend(day)) continue;
    const raw = (await read(INTRADAY_PREFIX + day))?.market?.[k];
    const block = day === today ? withPreOpenCache(k, raw, todayDaily, today) : raw;
    if (LOOKUP[k].has(block)) {
      // 區塊的值只來自 intraday；market-daily 讀不到只影響依賴它的欄位（成交量摘要、收盤定案）。
      try { return { day, block, daily: await readDailyDoc(read, day), found: true, failures }; } catch (e) {
        if (!(e instanceof KvReadError)) throw e;
        return { day, block, daily: null, dailyError: e, found: true, failures };
      }
    }
    if (block?.error) failures.mis ||= fetchFailure(block);
    else if (block && day === today && !MARKETS.includes(k)) pending = block;
    const daily = await readDailyDoc(read, day);
    if (LOOKUP[k].final(daily)) return { day, block: null, daily, found: true, failures };
    failures.closeFill ||= closeFillFailure(daily, k);
  }
  return { day: pending ? today : null, block: pending, daily: null, found: false, failures };
}

const latestMarket = (read, m, today) => latestBlock(read, m, today);

const NO_DATA_TODAY = { error: "no_data_today", fetchedAt: null };

/**
 * 讀取端決定 status 的唯一入口（PLAN-v2）。指數、成交量、類股、權值股（整塊與逐檔）、台指期都呼叫這裡，不各自寫 stale：
 *   - 時段內（各區塊自己的 session；live 可由呼叫端指定）：
 *       沒有今天的值（current 為 null：退回前一日或什麼都沒有）→ stale；
 *       有值照 freshness：suspect、來源時間太舊或最後一次抓取失敗 → stale、缺欄 → partial、其餘 ok；
 *       incomplete 時 ok 改 partial。
 *   - 時段外：資料不完整（incomplete，或 current 自己標 partial）→ partial，其餘 closed。
 *     沒更新、抓取失敗都不是 stale；error 由呼叫端照附。
 * live: false 用在已定型的資料（收盤報表、查詢過去日期），不看現在時間。
 */
function statusFor(current, state, now, { session = "open", staleAfterMs, incomplete = false, live } = {}) {
  const partial = incomplete || current?.status === "partial";
  if (!(live ?? isLiveSession(state, now, session))) return partial ? "partial" : "closed";
  if (!current) return "stale";
  const fresh = freshness(current, state, now, { session, staleAfterMs });
  return fresh === "ok" && partial ? "partial" : fresh;
}

/**
 * 退回前一交易日的資料時：status 照 statusFor（沒有今天的值：時段內 stale，時段外 closed／不完整為 partial）。
 * 但「今天開市卻只有前一日」要照實說：今天開市、已過該區塊的開盤時間時 error 帶今天的失敗原因，
 * 沒有就是 no_data_today；資料日期看 day 欄位。開盤前前一日本來就是最新值，不帶 no_data_today。
 * 行事曆不明時分不出休市還是沒抓到，只附今天抓取失敗的原因。
 * session 照各區塊自己的時段：股票／指數 "open"（09:00 起）、台指期看 futuresSession（08:45 起）。
 * order 是失敗原因的先後（成交量先看 MIS 再看收盤補抓；指數不取自收盤報表，只看 MIS）。
 * 回傳 { status, primary }，primary 為 { error, fetchedAt } 或 null。
 */
function pastDayStatus(state, now, order, { session = "open", incomplete = false } = {}) {
  let primary = (order || []).find(Boolean) || null;
  if (state.marketDay === true && taipeiParts(now).minuteOfDay >= sessionOpenMinute(session)) primary ||= NO_DATA_TODAY;
  return { status: statusFor(null, state, now, { session, incomplete }), primary };
}

/**
 * 比較基礎本身還沒定案：天數不足、有缺日、或行事曆不明時靠 noDataDays 推論範圍（日期可能多拿一天）。
 * 天數湊滿五天也一樣要揭露。上櫃沒有前 5 日同時間，另由 comparisonReason 說明。
 */
const prev5Unsettled = (prev, comparisonDays) =>
  comparisonDays < PREV_DAYS || Boolean(prev && (prev.status === "partial" || prev.noDataDays?.length || prev.missingDays?.length || prev.error));

// closed／stale／suspect 優先；比較基礎不足另由 comparisonDays／comparisonReason 表達。
function combineStatus(base, comparisonDays, prev = null) {
  if (base !== "ok") return base;
  return prev5Unsettled(prev, comparisonDays) ? "partial" : "ok";
}

const fallbackDays = (prev) => (prev?.days || []).filter((d) => d.fallbackFrom);

function comparisonReason(marketKey, prev, days) {
  if (marketKey === "tpex") return TPEX_PREV5.reason;
  if (!prev) return "前 5 日同時間資料還沒準備好（每天 08:00 由排程向證交所 MI_5MINS 取得）。";
  // 改用 OpenAPI 備援的日子資料本身完整，但 rwd 那次失敗要說出來。
  const fallbackNote = fallbackDays(prev).map((d) => `${d.day} 證交所報表抓取失敗（${d.fallbackFrom.error}），改用 OpenAPI 備援`).join("；");
  if (!prev5Unsettled(prev, days)) return fallbackNote ? `前 5 日同時間已齊（${fallbackNote}）。` : null;
  const notes = [
    prev.error,
    fallbackNote || null,
    prev.missingDays?.length ? `${prev.missingDays.join("、")} 證交所沒有資料` : null,
    prev.noDataDays?.length ? `行事曆未確認，${prev.noDataDays.join("、")} 因證交所沒有資料先當非交易日跳過，比較日期範圍未確認` : null,
  ].filter(Boolean);
  const head = days < PREV_DAYS ? `前 5 日同時間只有 ${days} 天可比` : "前 5 日同時間的比較基礎未定案";
  return `${head}${notes.length ? `（${notes.join("；")}）` : ""}。`;
}

/**
 * comparisonReason 裡有抓取失敗時，那次抓取的時間：前 5 日區塊的 error 是那次整理的 fetchedAt，
 * 備援日各自記了 rwd 失敗的時間；取最新的一個。沒有抓取失敗就不帶。
 */
function comparisonFields(marketKey, prev, days) {
  const reason = comparisonReason(marketKey, prev, days);
  if (marketKey !== "twse" || !prev) return { comparisonReason: reason };
  const times = [
    ...(prev.error && prev5Unsettled(prev, days) ? [prev.fetchedAt] : []),
    ...fallbackDays(prev).map((d) => d.fallbackFrom.fetchedAt),
  ].filter(Boolean).sort();
  return { comparisonReason: reason, ...(times.length ? { comparisonErrorAt: times[times.length - 1] } : {}) };
}

/**
 * 收盤報表不完整或抓不到：沒有官方金額，標 partial 並帶原因。看的是資料所屬那天：
 * 今天的資料盤中還在累積，收盤後才揭露；過去日期的資料已經定型，不管現在是什麼時段都揭露。
 */
function closeFillStatus(daily, day, marketKey, state, now) {
  const raw = daily?.day === day ? daily.final?.[marketKey] : null;
  if (!raw?.error || (day === state.today && isLiveSession(state, now))) return null;
  return { status: "partial", error: raw.error, fetchedAt: raw.fetchedAt || null };
}

/**
 * 同一塊資料可能同時有三種原因：主因（今天為什麼沒資料或今天抓取失敗）、收盤報表（補抓失敗或不完整）、
 * 最後一次 MIS 抓取失敗。每個參數是 { error, fetchedAt } 或 null；主因放 error，其餘各自列在
 * closeFillError／lastFetchError，抓取時間在對應的 errorAt／closeFillErrorAt／lastFetchErrorAt，不互相蓋掉。
 * 同一次抓取（原因與時間都相同）只列一次；不同來源剛好同一個錯誤碼（如都是 http_502）照樣分開列。
 */
const sameFailure = (a, b) => Boolean(a && b) && a.error === b.error && (a.fetchedAt || null) === (b.fetchedAt || null);
function errorFields(primary, closeFill, lastFetch) {
  const out = {};
  const put = (key, f) => {
    if (!f?.error) return;
    out[key] = f.error;
    if (f.fetchedAt) out[`${key}At`] = f.fetchedAt;
  };
  put("error", primary);
  if (!sameFailure(closeFill, primary)) put("closeFillError", closeFill);
  if (!sameFailure(lastFetch, primary)) put("lastFetchError", lastFetch);
  return out;
}

/**
 * 沒有今天的值（什麼都沒找到、今天的區塊還在等、或退回前一交易日）時的錯誤欄位：
 * 主因放 error，當天收盤補抓只留下的失敗（failures.closeFill）放 closeFillError，
 * 資料那一份自己最後一次抓取失敗放 lastFetchError。指數、類股、權值股、期貨都走這裡，不各寫一份。
 */
const missingTodayErrors = (primary, failures, lastFetch = null) => errorFields(primary, failures?.closeFill || null, lastFetch);

/**
 * 成交量的完整性跟指數欄位無關：指數區塊因缺開高低標的 partial 不算成交量不完整，交給 statusFor 前拿掉。
 * 來源時間、抓取失敗、suspect 照留。
 */
const turnoverView = (b) => (b?.status === "partial" ? { ...b, status: "ok" } : b);

function turnoverSummary(marketKey, block, day, daily, state, now, failures = null) {
  const { final, complete } = pickTurnover(daily, day, marketKey, block);
  const closeFill = closeFillStatus(daily, day, marketKey, state, now);
  // 收盤報表不完整或抓不到（closeFill）是資料不完整：時段外 partial。今天有收盤報表時已在時段外。
  const past = day !== state.today ? pastDayStatus(state, now, [failures?.mis, failures?.closeFill], { incomplete: Boolean(closeFill) }) : null;
  const base = past ? past.status : statusFor(final || turnoverView(block), state, now, { incomplete: Boolean(closeFill) });
  // 退回前一日時主因說的是今天為什麼沒資料；今天的資料則照舊看抓取失敗。
  // 今天的收盤補抓失敗沒當主因時優先佔 closeFillError（今天的失敗一定要看得到），否則放資料那天的報表原因。
  const blockFailure = fetchFailure(block);
  const primary = (past ? past.primary : failures?.mis) || (!final && blockFailure) || closeFill;
  const todayFill = past && failures?.closeFill && !sameFailure(failures.closeFill, primary) ? failures.closeFill : null;
  const fill = todayFill || closeFill;
  // 報表完整才蓋過 MIS；報表不完整或沒用報表時，MIS 最後一次失敗仍要列出。
  const lastFetch = complete ? null : blockFailure;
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
    // 資料所屬交易日；退回前一日時和今天不同，搭配 error（如 no_data_today）看，不會被當成今天的收盤。
    day,
    status: combineStatus(base, cmp.comparisonDays, prev),
    ...errorFields(primary, fill, lastFetch),
    cumLots: cum.lots,
    cumTrades: cum.trades,
    cumValueMillion: cum.value,
    valueUnavailableReason: cum.value == null ? VALUE_REASON[marketKey] : null,
    comparisonMinute: cum.label,
    ...cmp,
  };
  Object.assign(out, comparisonFields(marketKey, prev, cmp.comparisonDays));
  return out;
}

/**
 * 指數不取自收盤報表，主因只看 MIS；今天的收盤補抓失敗另列 closeFillError（只在退回前一日、
 * 或今天什麼都沒有時：今天有資料時報表原因由 turnover 自己揭露）。
 */
function indexBlock(marketKey, { day, block, daily, dailyError, failures }, state, now) {
  const mis = failures?.mis || null;
  if (!block) {
    // 今天只剩收盤報表（指數那份過期或沒抓到）：盤中才 stale，盤外 closed；失敗原因照附。
    const st = day === state.today
      ? { status: statusFor(null, state, now), primary: mis }
      : pastDayStatus(state, now, [mis]);
    return {
      source: null, asOf: null, fetchedAt: st.primary?.fetchedAt || null,
      status: st.status,
      ...(day === state.today ? errorFields(st.primary, null, null) : missingTodayErrors(st.primary, failures)),
      day,
      reason: day ? "index_cache_expired" : "no_cached_data",
      turnover: day ? turnoverSummary(marketKey, null, day, daily, state, now, failures) : null,
    };
  }
  const past = day === state.today ? null : pastDayStatus(state, now, [mis], { incomplete: block.status === "partial" });
  const status = past ? past.status : statusFor(block, state, now);
  const blockFailure = fetchFailure(block);
  const primary = (past ? past.primary : mis) || blockFailure;
  return {
    source: block.source,
    asOf: block.asOf || null,
    fetchedAt: mis?.fetchedAt || block.fetchedAt || null,
    status,
    ...(past ? missingTodayErrors(primary, failures, blockFailure) : errorFields(primary, null, blockFailure)),
    ...(block.missing?.length ? { missing: block.missing } : {}),
    day,
    price: block.price ?? null,
    prevClose: block.prevClose ?? null,
    change: block.change ?? null,
    changePct: block.changePct ?? null,
    open: block.open ?? null,
    high: block.high ?? null,
    low: block.low ?? null,
    turnover: dailyError ? unavailableTurnover(dailyError, day) : turnoverSummary(marketKey, block, day, daily, state, now, failures),
  };
}

function missingBlock(day, state, now, extra = {}, session = "open") {
  return {
    source: null, asOf: null, fetchedAt: null,
    status: statusFor(null, state, now, { session }),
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
 * 逐筆狀態一律由 statusFor 決定（today 為 false 時逐筆不是今天的值；incomplete 是呼叫端定義的逐筆不完整）再彙總：
 * 整塊是 stale／suspect 就照整塊；全部 stale 就 stale；有任何一筆不齊、或有解析失敗卻沒有舊值的項目（itemErrors），
 * 整塊就是 partial，時段內過期的列在 staleCodes。時段外逐筆不會是 stale：保留舊值、最後一次抓取失敗的那幾檔
 * 照樣 closed 並帶 error，代碼列在 errorCodes。
 */
function rollupItems(blockStatus, items, state, now, { today = true, itemErrors = null, incomplete = () => false } = {}) {
  const marked = items.map((it) => ({ ...it, status: statusFor(today ? it : null, state, now, { incomplete: incomplete(it) }) }));
  // 整塊 stale／suspect：逐筆跟著整塊，不顯示成正常收盤。
  if (!["ok", "partial", "closed"].includes(blockStatus)) return { status: blockStatus, items: marked.map((it) => (it.status === "closed" ? { ...it, status: blockStatus } : it)) };
  const errorsOut = itemErrors && Object.keys(itemErrors).length ? { itemErrors } : {};
  const staleCodes = marked.filter((it) => it.status === "stale" || it.status === "suspect").map((it) => it.code);
  const errorCodes = marked.filter((it) => it.error && !staleCodes.includes(it.code)).map((it) => it.code);
  const codesOut = { ...(staleCodes.length ? { staleCodes } : {}), ...(errorCodes.length ? { errorCodes } : {}) };
  if (staleCodes.length && staleCodes.length === marked.length) return { status: "stale", ...codesOut, ...errorsOut, items: marked };
  const settled = blockStatus === "closed" ? "closed" : "ok";
  if (blockStatus !== "partial" && !errorsOut.itemErrors && marked.every((it) => it.status === settled)) return { status: settled, ...codesOut, items: marked };
  return { status: "partial", ...codesOut, ...errorsOut, items: marked };
}

/**
 * 類股／權值股／期貨沒有今天的值時（退回前一交易日、什麼都沒找到、或今天的區塊還在等），跟指數一樣：
 * 狀態照 pastDayStatus，時段內是 stale，整塊與逐筆一起改；時段外維持 closed，搭配 day 看得出不是今天的收盤。
 * 錯誤欄位照 missingTodayErrors：今天的失敗原因或 no_data_today 放 error，今天收盤補抓的失敗放 closeFillError，
 * 區塊自己原本的 error（那份資料最後一次抓取失敗）改列 lastFetchError，三者不互相蓋掉。
 * 今天的區塊還在等（found 為 false、day 是今天）時沒有今天的主因，狀態照區塊自己的，只補 closeFillError。
 * 前一交易日的收盤定案仍標 finalized: true（那天的值確實定案）。
 */
function asOfToday(out, { day, found, failures }, state, now, session = "open") {
  if (found && day === state.today) return out;
  const past = day === state.today ? null : pastDayStatus(state, now, [failures?.mis], { session, incomplete: out.status === "partial" });
  const own = out.error ? { error: out.error, fetchedAt: out.errorAt || out.fetchedAt || null } : null;
  const primary = past?.primary || own;
  const { error: _error, errorAt: _errorAt, staleCodes, errorCodes, ...rest } = out;
  const errors = missingTodayErrors(primary, failures, primary === own ? null : own);
  const status = past?.status;
  if (status !== "stale") return { ...rest, ...(staleCodes ? { staleCodes } : {}), ...(errorCodes ? { errorCodes } : {}), ...errors };
  return {
    ...rest,
    status,
    ...errors,
    ...(primary?.fetchedAt ? { fetchedAt: primary.fetchedAt } : {}),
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
  const raw = daily?.day === day ? daily.final?.[key] : null;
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
    finalized: done,
    price: values.price, prevClose: values.prevClose, change: values.change, changePct: values.changePct,
    open: values.open, high: values.high, low: values.low,
    officialFields: ["price", ...SECTOR_OFFICIAL_FIELDS.filter((k) => f[k] != null)],
    ...(computed.length ? { computed } : {}),
    ...(intradayFields.length ? { intraday: { source: block.source, asOf: it.asOf, fields: intradayFields } } : {}),
    ...(missing.length ? { missing } : {}),
    ...(notes.length ? { note: notes.join("") } : {}),
  };
}

// 收盤補抓還會不會再試：19:30 收尾那次之後、或過去的日子，就不能說「排程會再補」。
const closeRetryNote = (day, state, now) => (day === state.today && taipeiParts(now).minuteOfDay <= LAST_CLOSE_RUN ? "排程會再補。" : "收盤補抓已結束，不會再補。");

function sectorsBlock(block, day, daily, state, now) {
  const { final, pendingReason, pendingError } = finalOf("sectors", daily, day);
  const items = sectorItems(block);
  const itemErrors = sectorErrors(block);
  if (!items.length && !final) {
    return missingBlock(day, state, now, { items: [], ...(block?.error || pendingError ? { error: block?.error || pendingError } : {}), ...(itemErrors ? { itemErrors } : {}) });
  }
  if (items.length && day === state.today && isLiveSession(state, now)) {
    const live = statusFor(block, state, now);
    return { ...blockMeta(block, live), day, ...rollupItems(live, items, state, now, { itemErrors }) };
  }
  // 以下是已定型的值（收盤後，或前一交易日的值；後者在時段內由 asOfToday 改成 stale）。
  const settle = (incomplete) => statusFor(null, state, now, { live: false, incomplete });
  // 收盤後沒有官方值：逐檔是盤中最後一筆，都不算定案；最後一次抓取失敗的那幾檔 error 照附。
  const unofficial = (it) => ({ ...it, source: block.source, status: settle(true), finalized: false });
  if (!final) {
    return {
      ...blockMeta(block, settle(true)), ...(pendingError ? { error: pendingError } : {}),
      day, finalized: false, finalReason: pendingReason,
      ...(itemErrors ? { itemErrors } : {}),
      items: items.map(unofficial),
    };
  }
  // 名冊用收盤補抓存下的那一份（daily.sectorRoster），跟補抓判斷定案用的是同一份、同一個 gaps 函式；
  // 還沒存過名冊的舊資料才用今天的狀態表現算。名冊外的代碼（理論上不會有）照盤中最後一筆列出。
  const roster = daily?.sectorRoster || sectorRoster(block);
  const byCode = new Map(items.map((it) => [it.code, it]));
  const merged = [];
  const seen = new Set();
  const listed = new Set();
  for (const { code, name } of roster) {
    const it = code ? byCode.get(code) : null;
    if (code) listed.add(code);
    const f = name ? final.items[name] : null;
    if (f) { merged.push({ ...closedSectorItem(it, f, final, block, day), code, name }); seen.add(name); }
    else if (it) merged.push(unofficial(it));
  }
  for (const it of items) if (!listed.has(it.code)) merged.push(unofficial(it));
  for (const [name, f] of Object.entries(final.items)) if (!seen.has(name)) merged.push({ ...closedSectorItem(null, f, final, block, day), name });
  for (const it of merged) if (it.source === final.source) it.status = settle(!it.finalized);
  const pending = merged.filter((it) => it.source !== final.source);
  const partial = merged.filter((it) => it.source === final.source && !it.finalized);
  // 名冊裡 MI_INDEX 沒有列、或有列但漲跌缺值：有的收盤價照用，整塊 partial。
  const lacking = FINAL.sectors.gaps(final, roster);
  const incomplete = lacking.length ? `證交所 MI_INDEX 還缺 ${lacking.join("、")} 的收盤列或漲跌，${closeRetryNote(day, state, now)}` : null;
  if (!pending.length && !partial.length && !incomplete) return { ...blockMeta(final, settle(false)), day, finalized: true, items: merged };
  const notes = [
    pending.length ? `證交所 MI_INDEX 沒有 ${pending.map((it) => it.name).join("、")} 的收盤值，這幾檔是盤中最後一筆（finalized false）。` : null,
    partial.length ? `${partial.map((it) => it.name).join("、")} 有欄位不是官方值或缺值，看各檔 note／missing。` : null,
    incomplete,
  ].filter(Boolean);
  return { ...blockMeta(final, settle(true)), day, finalized: false, finalReason: notes.join(""), items: merged };
}

function weightsBlock(block, day, state, now) {
  const base = { method: "estimate", note: WEIGHTS_NOTE };
  if (!block) return missingBlock(day, state, now, { ...base, items: [] });
  // 權重沒有收盤來源。時段內最後一次失敗（保留更早的估算附 error）是 stale；時段外是 closed 並保留 error，
  // 有個股算不出貢獻點數（沒有價格或昨收）才是 partial。
  const today = day === state.today;
  const status = statusFor(today ? block : null, state, now);
  if (!block.items?.length) {
    return {
      ...blockMeta(block, status),
      ...base, day, items: [],
      reason: block.reason === "weights_not_prepared" ? "今天的權重還沒算好（每天 08:00 由排程向證交所 openapi 取得）。" : "no_cached_data",
    };
  }
  const { source, asOf, fetchedAt, status: _stored, error, method, items, ...fields } = block;
  return {
    ...blockMeta(block, status), ...base, day, ...fields,
    ...rollupItems(status, items, state, now, { today, incomplete: (it) => it.points == null }),
  };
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
  const staleAfterMs = block?.preOpenCache ? PRE_OPEN_STALE_MS : undefined;
  const intraday = block?.price
    ? {
      price: block.price, prevSettle: block.prevSettle ?? null, change: block.change ?? null, changePct: block.changePct ?? null,
      high: block.high ?? null, low: block.low ?? null, indexPrice: block.indexPrice ?? null, indexAsOf: block.indexAsOf ?? null,
      basis: block.basis ?? null, basisPct: block.basisPct ?? null, basisReason: block.basisReason ?? null,
    }
    : null;
  const missingNote = block?.missing?.length ? { missing: block.missing } : {};
  if (block?.price && day === state.today && isLiveSession(state, now, session)) {
    return { ...blockMeta(block, statusFor(block, state, now, { session, staleAfterMs })), ...missingNote, day, ...contract, ...intraday };
  }
  // 以下是已定型的值（收盤後，或前一交易日的值；後者在時段內由 asOfToday 改成 stale）。
  const settle = (incomplete) => statusFor(null, state, now, { live: false, incomplete });
  if (!final) {
    return {
      ...blockMeta(block, settle(true)), ...(pendingError ? { error: pendingError } : {}),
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
    ...blockMeta(final, settle(incomplete)),
    day,
    ...contractFields(final.contractMonth, contractCodeOf(final.contractMonth), sameContract ? block.name ?? null : null, day),
    closeTime,
    finalized: !incomplete,
    ...(incomplete ? { missing, finalReason: `期交所日報缺 ${missing.join("、")}，${computed.some((k) => k !== "prevSettle") ? "漲跌先用收盤價與昨結算重算，" : ""}${fromIntraday.some((k) => k !== "prevSettle") ? "高低暫用盤中最後一筆，" : ""}${closeRetryNote(day, state, now)}` } : {}),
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

// 盤中／休市判斷要用今天的行事曆，它可能只在盤中補建的 prep 裡，所以今天兩個 key 都要讀。
const unavailableTurnover = (e, day) => ({ source: null, asOf: null, fetchedAt: null, day, status: "unavailable", error: e.message, reason: "kv_read_failed" });

async function readToday(read, now) {
  const today = taipeiParts(now).day;
  const todayDaily = await readDailyDoc(read, today);
  return { today, todayDaily, state: marketState(now, holidayFromDaily(todayDaily, today)) };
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
  return { ...rest, status: statusFor(block, state, now, { session: "pre_open", staleAfterMs: PRE_OPEN_STALE_MS }) };
}

// 讀取端遇到 KV 讀取失敗：快取可能還在，只是這次讀不到，不能回成「沒有資料」。
function kvUnavailable(e, now) {
  if (!(e instanceof KvReadError)) throw e;
  return { ok: false, status: "unavailable", generatedAt: now.toISOString(), error: e.message, reason: "市場快取這次讀取失敗（不是沒有資料），請稍後再試。" };
}

function unavailableSection(e) {
  if (!(e instanceof KvReadError)) throw e;
  return { source: null, asOf: null, fetchedAt: null, status: "unavailable", error: e.message, reason: "kv_read_failed", day: null };
}

function unavailableIndex(e) {
  if (!(e instanceof KvReadError)) throw e;
  return { source: null, asOf: null, fetchedAt: null, status: "unavailable", error: e.message, reason: "kv_read_failed", day: null, turnover: null };
}

export async function readMarketSnapshot(env, args = {}, now = new Date()) {
  if (!env?.health_kv) return { ok: false, error: "沒有 KV 綁定，無法讀取市場快取" };
  const asked = Array.isArray(args.sections) && args.sections.length ? args.sections.map(String) : SNAPSHOT_SECTIONS;
  const sections = asked.filter((s) => SNAPSHOT_SECTIONS.includes(s));
  const unsupported = asked.filter((s) => !SNAPSHOT_SECTIONS.includes(s));
  const read = kvReader(env);
  // 今天的 key 讀不到時，每個區塊都少了盤中／休市判斷，整份回 unavailable。
  let ctx;
  try { ctx = await readToday(read, now); } catch (e) { return kvUnavailable(e, now); }
  const { state, todayDaily } = ctx;
  const out = { ok: true, generatedAt: now.toISOString(), sections };
  if (sections.includes("state")) out.state = stateBlock(state, todayDaily);
  if (sections.includes("index")) {
    out.index = {};
    for (const m of MARKETS) {
      try {
        out.index[m] = indexBlock(m, await latestMarket(read, m, state.today), state, now);
      } catch (e) {
        out.index[m] = unavailableIndex(e);
      }
      out.index[m].preOpen = preOpenBlock(todayDaily?.day === state.today ? todayDaily.preOpen?.[m] : null, state, now);
    }
  }
  const section = async (key, build) => {
    try { return await build(await latestBlock(read, key, state.today, todayDaily)); } catch (e) { return unavailableSection(e); }
  };
  if (sections.includes("sectors")) out.sectors = await section("sectors", (sec) => asOfToday(sectorsBlock(sec.block, sec.day, sec.daily, state, now), sec, state, now));
  if (sections.includes("weights")) out.weights = await section("weights", (w) => asOfToday(weightsBlock(w.block, w.day, state, now), w, state, now));
  if (sections.includes("futures")) {
    out.futures = await section("futures", async (fut) => {
      // 收盤基差要用加權指數；它讀不到只讓基差缺值，期貨本身照給。
      const twse = await latestMarket(read, "twse", state.today).catch((e) => { if (e instanceof KvReadError) return {}; throw e; });
      return asOfToday(futuresBlock(fut.block, fut.day, fut.daily, state, now, twse.block), fut, state, now, futuresSession(state.today));
    });
  }
  if (unsupported.length) out.unsupportedSections = unsupported;
  return out;
}

/** 給既有工具的 index 物件用：上市成交量摘要，沒有就 { turnover: null, reason }。 */
export async function readTaiexTurnover(env, now = new Date()) {
  if (!env?.health_kv) return { turnover: null, reason: "no_kv" };
  try {
    const read = kvReader(env);
    const { state } = await readToday(read, now);
    const { day, block, daily, dailyError, failures } = await latestMarket(read, "twse", state.today);
    if (dailyError) throw dailyError;
    const turnover = day ? turnoverSummary("twse", block, day, daily, state, now, failures) : null;
    return turnover ? { turnover, reason: null } : { turnover: null, reason: "no_cached_turnover" };
  } catch (e) {
    if (e instanceof KvReadError) return { turnover: null, status: "unavailable", reason: "kv_read_failed", error: e.message };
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

  const read = kvReader(env);
  let intraday, daily;
  try {
    intraday = await read(INTRADAY_PREFIX + day);
    daily = await readDailyDoc(read, day);
  } catch (e) {
    return { ...kvUnavailable(e, now), day, market };
  }
  // 過去日期一律當收盤定值，用不到今天的行事曆；不讀今天的 key，它讀不到也不影響歷史序列。
  const state = marketState(now, holidayFromDaily(day === today ? daily : null, today));
  const block = intraday?.market?.[market] || null;
  const { final, complete } = pickTurnover(daily, day, market, block);
  const closeFill = closeFillStatus(daily, day, market, state, now);
  const blockFailure = fetchFailure(block);

  // 收盤後完整的 MI_5MINS 是定案值，有就優先，量比、預估與 close 欄位才會一致；不完整時只在它比 MIS 新才用。
  const fromFinal = Boolean(final);
  const rows = fromFinal ? final.minutes.map(([t, lots, trades]) => [t, lots, trades]) : block?.turnover?.length ? block.turnover : null;
  const src = fromFinal ? final : block;
  if (!rows) {
    // 沒有序列也要說為什麼：MIS 失敗為主因，收盤補抓失敗（盤中也照列，那是已發生的失敗）另列。
    const fill = daily?.day === day ? fetchFailure(daily.final?.[market]) : null;
    const primary = blockFailure || fill;
    return {
      ok: true,
      found: false,
      day,
      market,
      ...(primary ? { fetchedAt: primary.fetchedAt } : {}),
      ...errorFields(primary, fill, blockFailure),
      reason: day === today
        ? "今天還沒有盤中成交量紀錄（可能尚未開盤、休市，或排程還沒寫入）。"
        : "這一天沒有成交量紀錄（盤中序列只留約 36 小時；上市收盤後的 MI_5MINS 約留 10 天）。",
    };
  }

  const prev = market === "twse" && daily?.day === day ? daily.prev5?.twse || null : null;
  const prevDays = prev?.days || [];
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
  // 查過去的日期：資料已定型，不看現在時間。
  const base = statusFor(fromFinal ? final : turnoverView(block), state, now, { incomplete: Boolean(closeFill), ...(day !== today ? { live: false } : {}) });
  return {
    ok: true,
    found: true,
    day,
    market,
    interval,
    source: src.source || null,
    asOf: src.asOf || null,
    fetchedAt: src.fetchedAt || null,
    status: combineStatus(base, cmp.comparisonDays, prev),
    ...errorFields((!fromFinal && blockFailure) || closeFill, closeFill, complete ? null : blockFailure),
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
    ...comparisonFields(market, prev, cmp.comparisonDays),
    note: "time 是累計到該分鐘為止；lots 單位是張（交易單位），金額單位百萬元。盤中 MIS 沒有成交金額。資料只供個人使用，不得轉散布。",
  };
}
