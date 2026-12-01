/**
 * functions/market-snapshot.js — 大盤快照：排程寫 KV、MCP 工具只讀 KV。
 *
 * KV（health_kv）：
 *   intraday:<day>.market   盤中每分鐘那一次寫入裡順便帶（不增加寫入次數）：
 *                           { v, twse, tpex, sectors, weights, futures, breadth, prep? }
 *                           twse／tpex 含指數欄位與 turnover [[HH:MM, 張, 筆], ...]；
 *                           sectors 是以類股代碼為 key 的狀態表 { codes: { tNN: { name, value, error } } }（見 market-data.js）；
 *                           breadth 是漲跌家數：每批最近一次的家數＋每 5 分鐘一輪的加總，twse／tpex 各自一份摘要；
 *                           sectors／weights／futures 與 breadth.twse／breadth.tpex 另帶 errors：當日失敗清單（noteError，成功不清）；
 *                           futures 是當天唯一一份期貨快取：08:45–08:55 由盤前排程先寫、09:00 起盤中排程接著寫；
 *                           prep = 盤中補建的 { calendar, prev5, weights, breadthCodes }，讀取時與 market-daily 合併
 *   market-daily:<day>      { v, day, calendar, prev5:{ twse, tpex }, weights, breadthCodes:{ twse, tpex }, preOpen:{ twse, tpex },
 *                             final:{ twse, sectors, futures, breadth:{ twse, tpex } }, sectorNames:{ tNN: 名稱 | null }, sectorRoster:[{ code, name }] }
 *                           final.sectors／final.futures／final.breadth.* 的 errors 是收盤補抓的當日失敗清單；final.twse 照 PR-1 用 error；
 *                           sectorNames 是當天 MIS 出現過的類股代碼，下一個交易日的名冊用；
 *                           sectorRoster 是收盤補抓用的類股名冊（今天 ∪ 前一交易日的代碼），讀取端用同一份
 *
 * 寫入上限只由排程時間（event.scheduledTime 的分鐘）決定，不靠讀回 KV 剛寫的值：KV 要 60 秒以上
 * 才全域可見，讀回的舊值只拿來合併，以及「內容沒變就不寫」（只會更少，不會更多）。
 * market-daily 一天的上限：
 *   - 08:00 準備（行事曆＋前 5 日＋權重＋漲跌家數代號清單）：排程一天一次 → ≤1
 *   - 盤前 08:30–08:59：只有 :30／:35／…／:55 這 6 個分鐘會做事並寫入 → ≤6；前 5 日、權重、代號清單補抓併在裡面
 *   - 盤中：補建只寫進 intraday 每分鐘那一次 put，不寫 market-daily；唯一例外是盤前行事曆失敗、
 *     盤中才查到休市，只在 :00／:30 補記（09:00–13:30）→ ≤10，已記過就不寫，實際 1 次
 *   - 收盤後：14:00 與 15:00–19:30 每 30 分，排程一天 11 次、每次最多寫 1 次 → ≤11；MI_5MINS、MI_INDEX、期交所日報、
 *     上市／上櫃漲跌家數各自重試到定案；只有拿到新資料（收盤值、行事曆結果）才寫，失敗原因與補建的變動搭這些寫入或 19:30 收尾，不單獨寫
 * 開市日上限 1＋6＋11 = 18，正常 8–10 次；休市平日上限 1＋6＋10＋11，實際 1 次。
 * intraday:<day> 盤前另有期貨：只在排程分鐘 :45／:50／:55 寫 → ≤3，值沒變不寫。
 * 漲跌家數的 MIS 批次也依排程分鐘決定這一分鐘送哪幾批（breadthSlot），不看實際開始時間。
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
  sectorItems, sectorErrors, hasSectorValue, sectorNameMap, sectorRoster, sectorGaps, noteError,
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
 *   權重與漲跌家數代號清單（還沒準備好時）：股數＋STOCK_DAY_ALL（兩者共用）＋櫃買市值排行 3；基準日檢查走同一份行事曆，不另打
 *   盤前 MIS 試撮 1＋08:45 起台指期 futures_side 1；收盤 MI_5MINS＋MI_INDEX（IND、MS）＋期交所日報＋櫃買家數 5
 * 最壞是 08:45 之後的盤前那一分鐘：9＋3＋3＋2 = 17。tests/market-snapshot.test.mjs 的預算測試以長假後＋行事曆全失敗驗證。
 * 盤中排程不在這裡：每分鐘 getStockInfo 1＋futures_side 1＋漲跌家數最多 4 批（BREADTH_BATCHES_PER_MINUTE）。
 */
export const SUBREQUEST_BUDGET = 17;
// 證交所 rwd 短時間連打會被暫時封鎖 IP，循序且間隔送出。
const TWSE_GAP_MS = 2500;
const FETCH_TIMEOUT_MS = 8000;
const OPEN_MINUTE = 9 * 60;
const FUTURES_OPEN_MINUTE = 8 * 60 + 45;
const sessionOpenMinute = (session) => (session === "futures" || session === "futures_last_day" ? FUTURES_OPEN_MINUTE : OPEN_MINUTE);
const CLOSE_MINUTE = 13 * 60 + 30;
const PREP_RETRY_EVERY = 10;
const PRE_OPEN_WRITE_EVERY = 5;
const CLOSED_RECORD_EVERY = 30;
// 盤前每 5 分鐘才寫一次，讀取端要放寬到兩次多才算 stale。
const PRE_OPEN_STALE_MS = 7 * 60 * 1000;

const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const misUrl = (channels) => `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${channels.join("|")}&json=1&delay=0`;
const MIS_PRE_OPEN_URL = misUrl([MIS_CHANNELS.twse, MIS_CHANNELS.tpex]);
// 盤中每分鐘那一批 getStockInfo 要帶的大盤、櫃買、類股頻道；權值股依當天權重名單另外加。
const MIS_MARKET_CHANNELS = [MIS_CHANNELS.twse, MIS_CHANNELS.tpex, ...SECTOR_CODES.map((c) => `tse_${c}.tw`)];
const stockChannels = (codes) => codes.map((c) => `tse_${c}.tw`);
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

/**
 * 排程這一次「該在哪一分鐘」：寫入節流一律看 event.scheduledTime，不看實際開始時間（排程可能晚幾十秒才跑），
 * 也不看 KV 讀回的內容。測試沒給 scheduledTime 時用 now。
 */
const scheduledMinute = (deps, now) => taipeiParts(deps.scheduledTime != null ? new Date(deps.scheduledTime) : now).minuteOfDay;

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

const codesReady = (codes) => Object.keys(BREADTH_MARKETS).every((m) => codes?.[m]?.codes?.length);

function shiftDay(day, delta) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + delta * 86400000).toISOString().slice(0, 10);
}

function isWeekend(day) {
  const w = new Date(`${day}T00:00:00Z`).getUTCDay();
  return w === 0 || w === 6;
}

// ── MIS：盤中每分鐘一次 getStockInfo 批次（大盤、櫃買、類股、權值股）＋ 台指期 ─────────

export const failedMinute = (error) => ({ twse: { error }, tpex: { error }, sectors: { error }, weights: { error }, futures: { error } });

/**
 * 這一分鐘要用的名單：權值股取當天 market-daily 的 weights（08:00 算好），沒有就看盤中補建的 prep.weights；
 * 漲跌家數代號清單也一樣，逐市場先看 market-daily、再看 prep。
 * 讀不到 KV（暫時失敗）和「還沒算好」要分開：前者帶 basisError，合併時保留上一次的估算與家數，不能當成沒有名單清空。
 */
async function minuteBasis(env, today) {
  if (!env?.health_kv) return { basis: null, breadthCodes: null };
  const soft = (key) => readJson(env, key).then((value) => ({ value }), (e) => {
    if (!(e instanceof KvReadError)) throw e;
    return { value: null, error: "kv_read_failed" };
  });
  const daily = await soft(DAILY_PREFIX + today);
  const doc = daily.value?.day === today ? daily.value : null;
  const fromDaily = doc?.weights?.pool?.length ? doc.weights : null;
  if (fromDaily && codesReady(doc.breadthCodes)) return { basis: fromDaily, breadthCodes: doc.breadthCodes };
  const intraday = await soft(INTRADAY_PREFIX + today);
  const prep = intraday.value?.market?.prep;
  const breadthCodes = mergeCodeLists(doc?.breadthCodes, prep?.breadthCodes);
  const basis = fromDaily || (prep?.weights?.pool?.length ? prep.weights : null);
  const basisError = daily.error || intraday.error;
  return { basis, breadthCodes, ...(basisError ? { basisError } : {}) };
}

/**
 * 這一分鐘要搭進取價那一次 MIS 批次的頻道（quote.js 的 misTap）。權值股代碼來自 KV 的權重名單，
 * 所以要在取價之前先讀好；讀不到就只帶大盤與類股，權值股這一分鐘記 basisError。
 */
export async function marketMinuteTap(env, today) {
  // 這一步在取價之前：權重名單出什麼錯都不能擋到個股分 K。
  const { basis, basisError, breadthCodes } = await minuteBasis(env, today).catch((e) => ({ basis: null, basisError: errText(e), breadthCodes: null }));
  const codes = basis ? basis.pool.slice(0, WEIGHT_TOP).map((p) => p.code) : [];
  return { channels: [...MIS_MARKET_CHANNELS, ...stockChannels(codes)], codes, basis, basisError, breadthCodes };
}

export async function fetchMisFutures(today, { fetchImpl = fetch } = {}) {
  try {
    return parseMisFutures((await fetchJson(MIS_FUTURES_URL, { fetchImpl, headers: { referer: MIS_REFERER } })).json, today);
  } catch (e) {
    return { error: errText(e) };
  }
}

/**
 * 盤中每分鐘的大盤、類股、權值股、台指期。
 * - tap 帶著取價那一次 MIS 的原始回應（json）或失敗原因（error）時直接用，不另打 getStockInfo；
 *   取價沒打 MIS（/quote 15 秒快取命中、清單沒有上市代碼）才用 tap.channels 自己打一次。每分鐘 getStockInfo 仍是 1 次。
 * - 台指期在另一個檔 futures_side.txt，沒辦法併進 ex_ch，每分鐘另打一次；呼叫端可先開始抓（futures）跟取價並行。
 * - 漲跌家數是另外的個股批次（每批 100 檔），不併進上面那一批：等那一批結束後才循序送，
 *   送哪幾批依排程分鐘（scheduledTime），時間預算從這一分鐘的排程開始算（startedAt，呼叫端傳入；沒給就從這裡開始）。
 */
export async function fetchMarketMinute(env, today, { fetchImpl = fetch, tap = null, futures = null, scheduledTime = null, now = () => new Date(), sleep = defaultSleep, startedAt = null } = {}) {
  const started = startedAt ?? now().getTime();
  const t = tap || await marketMinuteTap(env, today);
  const futuresTask = futures || fetchMisFutures(today, { fetchImpl });
  let json = t.json || null;
  let error = t.error ? errText(t.error) : null;
  if (!json && !error) {
    try { ({ json } = await fetchJson(misUrl(t.channels), { fetchImpl, headers: { referer: MIS_REFERER } })); } catch (e) { error = errText(e); }
  }
  const out = json
    ? {
      ...parseMisIndices(json, today),
      sectors: parseMisSectors(json, today),
      weights: { basis: t.basis, ...(t.basisError ? { basisError: t.basisError } : {}), stocks: parseMisStocks(json, today, t.codes) },
    }
    : failedMinute(error);
  out.futures = await futuresTask;
  const minute = scheduledMinute({ scheduledTime }, now());
  out.breadth = await fetchBreadthMinute(t.breadthCodes, today, json ? null : error, minute, { fetchImpl, now, sleep, startedAt: started, basisError: t.basisError });
  return out;
}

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
 * 盤前排程寫的也是 prev.futures（runPreOpenFutures），09:00 第一分鐘就以它為舊值，不必另外接。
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

// 主批回的不是 JSON（MIS 安全頁）：自己打時是 not_json，搭 quote.js 取價那一次時是 res.json() 的 SyntaxError 訊息。
const misBlocked = (error) => Boolean(error) && (error === "not_json" || /JSON|Unexpected token/i.test(error));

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
 * 代號清單讀不到時回 reason，basisError 表示是 KV 讀取失敗（不是還沒準備好）。
 */
async function fetchBreadthMinute(codeLists, today, mainError, minute, { fetchImpl, now, sleep, startedAt, basisError }) {
  const batches = breadthBatches(codeLists);
  if (!batches.length) return { reason: "codes_not_prepared", ...(basisError ? { basisError } : {}) };
  const slot = breadthSlot(minute, batches.length);
  if (!slot) return { idle: true };
  const batchCount = {};
  const expected = {};
  for (const market of Object.keys(BREADTH_MARKETS)) {
    batchCount[market] = batches.filter((b) => b.market === market).length;
    expected[market] = codeLists?.[market]?.codes?.length || null;
  }
  let stop = misBlocked(mainError) ? BREADTH_BLOCKED : null;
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
  const needWeights = !doc.weights?.pool?.length;
  // STOCK_DAY_ALL 權重和上市代號清單共用同一次下載。
  const dayAll = needWeights || !doc.breadthCodes?.twse?.codes?.length
    ? fetchJson(DAY_ALL_URL, { fetchImpl, timeoutMs: WEIGHTS_TIMEOUT_MS }).catch((e) => ({ error: errText(e) }))
    : null;
  if (needWeights) {
    const w = await prepareWeights(p.day, now, fetchImpl, deps.runCalendar, dayAll);
    info.weights = w.error ? { error: w.error } : { basisDay: w.basisDay, top: w.pool.slice(0, WEIGHT_TOP).map((x) => x.code) };
    if (!w.error) { doc.weights = w; info.weightsAdded = true; }
  }
  if (!codesReady(doc.breadthCodes)) {
    const codes = await prepareBreadthCodes(p.day, now, fetchImpl, deps.runCalendar, dayAll, doc.breadthCodes);
    info.breadthCodes = codes.summary;
    if (codes.changed) { doc.breadthCodes = codes.value; info.codesAdded = true; }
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
  const done = (d) => d?.calendar?.closed === true
    || (d?.calendar?.closed === false && prev5Settled(d.prev5?.twse) && d.weights?.pool?.length > 0 && codesReady(d.breadthCodes));
  // 不回 prep：讀不到既有結果時從零重建的 prep 會被 withPrep 當成較新的值，蓋掉較完整的前 5 日。
  let daily;
  try { daily = await readJson(env, DAILY_PREFIX + p.day); } catch (e) { return abortOnKvRead(e); }
  if (done(daily)) return { ok: true, skipped: "already_prepared" };
  let intraday;
  try { intraday = await readJson(env, INTRADAY_PREFIX + p.day); } catch (e) { return abortOnKvRead(e); }
  const doc = withPrep(daily, intraday?.market?.prep || null, p.day);
  if (done(doc)) return { ok: true, skipped: "already_prepared" };
  if (doc.calendar && scheduledMinute(deps, now) % PREP_RETRY_EVERY !== 0) return { ok: true, skipped: "retry_later" };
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
 * 只在排程分鐘 :00／:30 動作（09:00–13:30 最多 10 次）；已記成休市或讀取失敗就不寫，實際一天 1 次。
 * status 是呼叫端已查到的 marketClosedStatus 結果，不再重查。
 */
export async function recordMarketClosed(env, status, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  if (status?.closed !== true) return { ok: true, skipped: "not_closed" };
  if (scheduledMinute(deps, now) % CLOSED_RECORD_EVERY !== 0) return { ok: true, skipped: "not_write_minute", wrote: false };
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
const futuresKey = (b) => JSON.stringify([b?.status, b?.asOf, b?.price, b?.prevSettle, b?.high, b?.low, b?.missing, (b?.errors || []).map((e) => [e.source, e.error])]);
// 09:00 前加權指數還沒開盤，盤前的期貨沒有同一分鐘的指數可算基差。
const PRE_OPEN_INDEX = { error: "pre_open" };
// intraday.js 的 TTL；盤前先建的 intraday:<day> 由盤中排程接著寫，TTL 要一樣。
const INTRADAY_TTL_SECONDS = 60 * 60 * 36;
// 盤前寫 intraday:<day> 是「讀 → 合併 → 寫」，要在 09:00 盤中排程讀它之前落地，
// 否則晚到的盤前寫入會用沒有 09:00 分 K 的舊文件蓋掉盤中那一次。這裡看實際時間（排程 :55 拖太晚就不寫）。
const PRE_OPEN_FUTURES_LAST_WRITE = 8 * 60 + 57;

/**
 * 08:45 台指期日盤開盤後：寫進盤中同一份 intraday:<day>.market.futures、用同一個 mergeFutures，
 * 盤中排程與讀取端都只看這一份。runPreOpen 只在排程分鐘 :45／:50／:55 叫它，每次最多寫一次（≤3），值沒變不寫。
 */
async function runPreOpenFutures(env, p, now, fetchImpl, deps) {
  const key = INTRADAY_PREFIX + p.day;
  const fetching = (deps.fetchPreOpenFutures || fetchPreOpenFutures)(p.day, { fetchImpl });
  let stored;
  try { stored = await readJson(env, key); } catch (e) {
    if (!(e instanceof KvReadError)) throw e;
    await fetching;
    return { status: "kv_read_failed", wrote: false };
  }
  const doc = stored?.day === p.day ? stored : { v: 1, day: p.day };
  const market = doc.market || { v: 1 };
  const futures = mergeFutures(market.futures, await fetching, PRE_OPEN_INDEX, now);
  const write = futuresKey(futures) !== futuresKey(market.futures) && p.minuteOfDay <= PRE_OPEN_FUTURES_LAST_WRITE;
  if (write) await env.health_kv.put(key, JSON.stringify({ ...doc, market: { ...market, futures } }), { expirationTtl: INTRADAY_TTL_SECONDS });
  return { status: futures.status, wrote: write };
}

/**
 * 盤前排程每分鐘都會叫，但只有排程分鐘 :30／:35／…／:55 做事：打一次 MIS 試撮、值有變才寫（≤6 次）；
 * :45／:50／:55 另抓台指期寫進 intraday（≤3 次）。其他分鐘的結果反正不能寫，就連 MIS 也不打。
 * 08:00 沒準備好時每次都補行事曆／前 5 日／權重／漲跌家數代號清單，不齊時在 :30／:40／:50 補，併在同一次寫入。
 */
export async function runPreOpen(env, deps = {}) {
  deps = withRunCalendar(deps);
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  const p = taipeiParts(now);
  if (p.weekday === 0 || p.weekday === 6) return { ok: true, skipped: "weekend" };
  const minute = scheduledMinute(deps, now);
  if (minute % PRE_OPEN_WRITE_EVERY !== 0) return { ok: true, skipped: "not_write_minute", wrote: false };
  let doc;
  try { doc = await readDaily(env, p.day); } catch (e) { return abortOnKvRead(e); }

  let prep = { changed: false };
  if (!doc.calendar || minute % PREP_RETRY_EVERY === 0) prep = await prepareDoc(env, doc, p, now, deps);
  if (doc.calendar?.closed === true) {
    if (prep.changed) await writeDaily(env, doc);
    return { ok: true, skipped: "holiday", wrote: prep.changed };
  }

  const fetchImpl = deps.fetchImpl || fetch;
  const [parsed, futures] = await Promise.all([
    (deps.fetchPreOpen || fetchPreOpenMis)(p.day, { fetchImpl }),
    minute >= FUTURES_OPEN_MINUTE ? runPreOpenFutures(env, p, now, fetchImpl, deps) : null,
  ]);
  const fetchedAt = now.toISOString();
  const preOpen = {
    twse: mergePreOpenMarket(doc.preOpen?.twse, parsed?.twse, fetchedAt),
    tpex: mergePreOpenMarket(doc.preOpen?.tpex, parsed?.tpex, fetchedAt),
  };
  const preOpenChanged = ["twse", "tpex"].some((m) => preOpenKey(preOpen[m]) !== preOpenKey(doc.preOpen?.[m]));
  const result = {
    ok: true, trial: { twse: preOpen.twse.status, tpex: preOpen.tpex.status },
    ...(futures ? { futures } : {}),
    ...(prep.comparisonDays != null ? { comparisonDays: prep.comparisonDays } : {}),
    ...(prep.weights ? { weights: prep.weights } : {}),
    ...(prep.breadthCodes ? { breadthCodes: prep.breadthCodes } : {}),
  };
  if (!(prep.changed || preOpenChanged)) return { ...result, wrote: false };
  doc.preOpen = preOpen;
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

// 收盤後每次排程最多寫一次（14:00、15:00–19:30 每 30 分 → ≤11），而且只有拿到新資料才寫；
// 失敗原因、補建資料的變動只搭這些寫入，或在排程 19:30 那一次收尾時寫，不單獨寫。
const LAST_CLOSE_RUN = 19 * 60 + 30;
const FUTURES_FINAL_FIELDS = ["change", "changePct", "open", "high", "low"];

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
 * 收盤來源共用一套規則：報表常分批補齊、偶爾回舊檔，所以逐欄合併（新報表缺的欄位保留舊值），
 * 合併結果再跟已存的比一次（judgeCandidate），合併不能讓資料變得更不完整；gaps 空了才算定案，否則之後的排程再補。
 * path 是存在 final 的哪裡（沒有就是 final.<key>）；rwd 是證交所 rwd，同一輪連打要間隔。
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
  breadthTwse: breadthFinal("twse", "twse-mi-index-ms", "mi_index_ms", MS_URL, parseTwseBreadthClose, true),
  breadthTpex: breadthFinal("tpex", "tpex-highlight", "tpex_highlight", TPEX_HIGHLIGHT_URL, parseTpexBreadthClose, false),
};
const FINAL_KEYS = Object.keys(FINAL);

/** final 裡這個來源的值：漲跌家數存在 final.breadth.<市場>，其他直接是 final.<key>。 */
const finalGet = (final, key) => {
  const path = FINAL[key]?.path;
  return path ? final?.[path[0]]?.[path[1]] : final?.[key];
};
const finalSet = (final, key, block) => {
  const path = FINAL[key].path;
  return path ? { ...(final || {}), [path[0]]: { ...(final?.[path[0]] || {}), [path[1]]: block } } : { ...(final || {}), [key]: block };
};

const FINAL_META = ["fetchedAt", "status", "error", "errors", "missing"];
const finalData = (f) => JSON.stringify(Object.entries(f || {}).filter(([k]) => !FINAL_META.includes(k)));
// 失敗時間不算變動：同一個原因重試一整晚也只在別的寫入或 19:30 收尾時落地。
const finalMeta = (f) => JSON.stringify([f?.status, f?.error, f?.missing, (f?.errors || []).map((e) => [e.source, e.error])]);

/**
 * 上市成交量的 final 是 PR-1 的格式：error 只留最近一次、成功就清掉，讀取端照它判斷報表狀態。
 * 類股、期貨、漲跌家數改記當日失敗清單（noteError），成功不清，讀取端原樣帶出。
 */
const closeFailure = (key, kept, error, at) => (key === "twse" ? { error } : { errors: noteError(kept?.errors, "closeFill", error, at) });
const lastCloseFailure = (key, f) => (key === "twse" ? f?.error : f?.errors?.find((e) => e.source === "closeFill")?.error) || null;

// 前一交易日的代碼也算：今天 MIS 整天漏掉的類股，收盤對照時才不會無聲消失。
async function sectorRosterFor(env, day, block) {
  for (let i = 1; i <= KV_LOOKBACK_DAYS; i++) {
    const d = shiftDay(day, -i);
    if (isWeekend(d)) continue;
    const prev = await readJson(env, DAILY_PREFIX + d);
    if (prev?.day === d && Object.keys(prev.sectorNames || {}).length) return sectorRoster(block, prev.sectorNames);
  }
  return sectorRoster(block);
}

/**
 * 收盤後（14:00 與 15:00–19:30 每 30 分）。盤中補建也在這裡落到 market-daily，因為盤中不寫它；
 * 沒有新資料的變動等到排程 19:30 收尾時一起寫。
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
  let dirty = ["calendar", "prev5", "weights", "breadthCodes"].some((k) => doc[k] !== stored[k]);
  let fresh = false;
  if (doc.calendar?.closed == null) {
    const cal = await deps.runCalendar(p.day);
    if (cal?.closed != null) {
      doc.calendar = { closed: cal.closed, reason: cal.reason || null, source: cal.source || null, checkedAt: now.toISOString() };
      dirty = fresh = true;
    }
  }
  const lastRun = scheduledMinute(deps, now) >= LAST_CLOSE_RUN;
  const save = async (result) => {
    const write = dirty && (fresh || lastRun);
    if (write) await writeDaily(env, doc);
    return { ...result, wrote: write, ...(dirty && !write ? { deferred: true } : {}) };
  };
  if (doc.calendar?.closed === true) return save({ ok: true, skipped: "holiday" });

  // 今天 MIS 出現過的代碼跟著這一天的任何一次寫入落地（不單獨用掉寫入），下一個交易日的名冊才有前一日的代碼。
  const names = { ...(doc.sectorNames || {}) };
  for (const [code, name] of Object.entries(sectorNameMap(intraday?.market?.sectors))) names[code] = name || names[code] || null;
  if (Object.keys(names).length && JSON.stringify(names) !== JSON.stringify(doc.sectorNames || {})) {
    doc.sectorNames = names;
    dirty = true;
  }
  // 前幾天的代碼讀不到時不能拿較短的名冊重判定案，整輪不寫（這一輪的行事曆結果下一輪會再查）。
  let known;
  try { known = await sectorRosterFor(env, p.day, intraday?.market?.sectors); } catch (e) { return abortOnKvRead(e); }
  // 解析好的名冊存一份：讀取端用這同一份、同一個 FINAL.sectors.gaps 判斷還缺什麼，不各自重算。
  // 已有官方值時名冊會改變定案判斷，值得用掉一次寫入；只有失敗紀錄時搭別的寫入。
  if (known.length && JSON.stringify(known) !== JSON.stringify(doc.sectorRoster ?? null)) {
    doc.sectorRoster = known;
    dirty = true;
    fresh ||= FINAL.sectors.has(doc.final?.sectors);
  }
  const gapsOf = (key, f) => (FINAL[key].has(f) ? FINAL[key].gaps(f, known) : ["no_data"]);
  const todo = FINAL_KEYS.filter((k) => gapsOf(k, finalGet(doc.final, k)).length);
  if (!todo.length) return save({ ok: true, skipped: "already_filled" });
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
      const changed = lastCloseFailure(key, kept) !== got.error;
      dirty ||= changed;
      // 類股、期貨、漲跌家數的失敗時間每次都更新（記最後一次），但原因沒變不單獨用掉寫入；上市成交量照 PR-1 原因沒變就不動。
      if (changed || key !== "twse") {
        doc.final = finalSet(doc.final, key, { ...(kept || { source: src.source, status: "stale" }), fetchedAt, ...closeFailure(key, kept, got.error, fetchedAt) });
      }
      continue;
    }
    const merged = src.fields(p.day, src.merge(src.has(kept) ? kept : null, got.data));
    // 合併後缺得比已存的多（例如較新的分鐘缺金額）或來源時間倒退：保留已存的資料，只更新抓取時間與缺項。
    const verdict = src.has(kept)
      ? judgeCandidate({ at: src.at(p.day, kept), missing: gapsOf(key, kept).length }, { at: src.at(p.day, merged), missing: gapsOf(key, merged).length })
      : "take";
    const block = { source: src.source, fetchedAt, status: "ok", ...(verdict === "take" || verdict === "same" ? merged : src.fields(p.day, src.data(kept))) };
    if (key !== "twse") block.errors = kept?.errors || [];
    const missing = gapsOf(key, block);
    if (missing.length) Object.assign(block, { status: "partial", missing }, closeFailure(key, kept, `${src.prefix}_incomplete:${missing.join(",")}`, fetchedAt));
    const newData = finalData(block) !== finalData(kept);
    const changed = newData || finalMeta(block) !== finalMeta(kept);
    dirty ||= changed;
    fresh ||= newData;
    if (changed || key !== "twse") doc.final = finalSet(doc.final, key, block);
    if (missing.length) result.partial[key] = missing;
    else result.filled.push(key);
  }
  if (Object.keys(result.errors).length) result.ok = false;
  if (result.filled.includes("twse")) result.cumValueMillion = doc.final.twse.cumValueMillion;
  for (const k of ["partial", "errors"]) if (!Object.keys(result[k]).length) delete result[k];
  for (const k of ["filled", "pending"]) if (!result[k].length) delete result[k];
  return save(result);
}

// ── 讀取（MCP 工具；只讀 KV）──────────────────────────────────

function holidayFromDaily(daily, day) {
  if (daily?.day !== day || !daily.calendar) return { closed: null, reason: null, source: null };
  return daily.calendar;
}

const MARKETS = ["twse", "tpex"];
const hasQuote = (block) => Number.isFinite(Date.parse(block?.asOf || ""));

const fetchFailure = (b) => (b?.error ? { error: b.error, fetchedAt: b.fetchedAt || null } : null);
// 收盤補抓只留下失敗原因、沒有分鐘列（例如 502）：這一天沒有資料，但失敗本身要讓讀取端看得到。
const closeFillFailure = (daily, market) => (daily?.final?.[market] && !usableFinal(daily, market) ? fetchFailure(daily.final[market]) : null);

/**
 * 讀取端每次請求共用一份 KV 讀取結果：兩個市場往回找時會碰到同一批 key，同一個 key 只讀一次，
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
 * 往回找這個市場最近一次有值的區塊。當天第一次 MIS 就失敗時，intraday 裡只有 { error }，
 * 不能擋住前一交易日的值；這時帶回前一交易日的值，並附上跳過的日子裡最新的失敗：
 * failures.mis 是 MIS，failures.closeFill 是收盤補抓（final 只有錯誤、沒有分鐘列）。
 * intraday:<day> 只留 36 小時；過期後退到 market-daily 收盤補的 final（留 10 天），連假後也找得到最後一個交易日。
 * 兩個市場各找各的：上櫃往回讀到壞掉的 key，不能拖垮今天就有值的上市。
 */
async function latestMarket(read, m, today) {
  const failures = { mis: null, closeFill: null };
  for (let i = 0; i < KV_LOOKBACK_DAYS; i++) {
    const day = shiftDay(today, -i);
    if (isWeekend(day)) continue;
    const block = (await read(INTRADAY_PREFIX + day))?.market?.[m];
    if (hasQuote(block)) {
      // 指數欄位只來自 intraday；market-daily 讀不到只影響成交量摘要。
      try { return { day, block, daily: await readDailyDoc(read, day), failures }; } catch (e) {
        if (!(e instanceof KvReadError)) throw e;
        return { day, block, daily: null, dailyError: e, failures };
      }
    }
    failures.mis ||= fetchFailure(block);
    const daily = await readDailyDoc(read, day);
    if (usableFinal(daily, m)) return { day, block: null, daily, failures };
    failures.closeFill ||= closeFillFailure(daily, m);
  }
  return { day: null, block: null, daily: null, failures };
}

const NO_DATA_TODAY = { error: "no_data_today", fetchedAt: null };

/**
 * 退回前一交易日的資料時：stale 只在盤中判定，盤外一律 closed（收盤後沒更新是正常的）。
 * 但「今天開市卻只有前一日」要照實說：今天開市、已過 09:00 時 error 帶今天的失敗原因，
 * 沒有就是 no_data_today；資料日期看 day 欄位。開盤前前一日本來就是最新值，不帶 no_data_today。
 * 行事曆不明時分不出休市還是沒抓到，只附今天抓取失敗的原因。
 * order 是失敗原因的先後（成交量先看 MIS 再看收盤補抓；指數不取自收盤報表，只看 MIS）。
 * 回傳 { status, primary }，primary 為 { error, fetchedAt } 或 null。
 */
function pastDayStatus(state, now, order) {
  let primary = order.find(Boolean) || null;
  if (state.marketDay === true && taipeiParts(now).minuteOfDay >= OPEN_MINUTE) primary ||= NO_DATA_TODAY;
  return { status: isLiveSession(state, now) ? "stale" : "closed", primary };
}

/**
 * 盤外 freshness 一律回 closed；快取區塊本身標 partial（MIS 缺欄位、試撮沒給值）時，
 * 那是資料不完整，不是收盤定值，不能被 closed 蓋掉。
 */
const withPartialBlock = (status, block) => (status === "closed" && block?.status === "partial" ? "partial" : status);
const blockStatus = (block, state, now, opts) => withPartialBlock(freshness(block, state, now, opts), block);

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

// 時間判斷出 closed 時，報表不完整要改成 partial；stale／suspect 本身已經不是 closed，保留。
const withCloseFill = (timeBase, closeFill) => (closeFill && timeBase === "closed" ? closeFill.status : timeBase);

function turnoverSummary(marketKey, block, day, daily, state, now, failures = null) {
  const { final, complete } = pickTurnover(daily, day, marketKey, block);
  const closeFill = closeFillStatus(daily, day, marketKey, state, now);
  const past = day !== state.today ? pastDayStatus(state, now, [failures?.mis, failures?.closeFill]) : null;
  const timeBase = past ? past.status : final ? "closed" : freshness(block, state, now);
  const base = withCloseFill(timeBase, closeFill);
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
      ? { status: isLiveSession(state, now) ? "stale" : "closed", primary: mis }
      : pastDayStatus(state, now, [mis]);
    return {
      source: null, asOf: null, fetchedAt: st.primary?.fetchedAt || null,
      status: st.status,
      ...errorFields(st.primary, day === state.today ? null : failures?.closeFill, null),
      day,
      reason: day ? "index_cache_expired" : "no_cached_data",
      turnover: day ? turnoverSummary(marketKey, null, day, daily, state, now, failures) : null,
    };
  }
  const past = day === state.today ? null : pastDayStatus(state, now, [mis]);
  const status = past ? withPartialBlock(past.status, block) : blockStatus(block, state, now);
  const blockFailure = fetchFailure(block);
  const primary = (past ? past.primary : mis) || blockFailure;
  return {
    source: block.source,
    asOf: block.asOf || null,
    fetchedAt: mis?.fetchedAt || block.fetchedAt || null,
    status,
    ...errorFields(primary, past ? failures?.closeFill : null, blockFailure),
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
  return { ...block, status: blockStatus(block, state, now, { session: "pre_open", staleAfterMs: PRE_OPEN_STALE_MS }) };
}

// 讀取端遇到 KV 讀取失敗：快取可能還在，只是這次讀不到，不能回成「沒有資料」。
function kvUnavailable(e, now) {
  if (!(e instanceof KvReadError)) throw e;
  return { ok: false, status: "unavailable", generatedAt: now.toISOString(), error: e.message, reason: "市場快取這次讀取失敗（不是沒有資料），請稍後再試。" };
}

function unavailableIndex(e) {
  if (!(e instanceof KvReadError)) throw e;
  return { source: null, asOf: null, fetchedAt: null, status: "unavailable", error: e.message, reason: "kv_read_failed", day: null, turnover: null };
}

// ── 讀取：類股、權值股、台指期 ────────────────────────────────

/**
 * 各區的 status 只在這裡決定（規則同 PR-1），不各自寫 stale。
 * live: false 用在已定型的資料（收盤報表、前一交易日的值），不看現在時間。
 * closedAt：時段外沿用盤中最後一筆（還沒換成收盤值）時，以收盤那一刻判斷它當時是不是已經停更。
 */
function statusFor(current, state, now, { session = "open", staleAfterMs, incomplete = false, live, closedAt } = {}) {
  const partial = incomplete || current?.status === "partial";
  const liveNow = live ?? isLiveSession(state, now, session);
  if (!liveNow && !(closedAt && current)) return partial ? "partial" : "closed";
  if (!current) return "stale";
  // 寫入端在抓取失敗時把區塊標 stale、沿用舊值；原因記在 errors，不在區塊上。
  const fresh = current.status === "stale" ? "stale"
    : freshness(current, liveNow ? state : { session }, liveNow ? now : closedAt, { session, staleAfterMs });
  return fresh === "ok" && partial ? "partial" : fresh;
}

/**
 * pick：從 intraday 的 market 取這一區（預設 market[key]）。漲跌家數上市、上櫃共用 market.breadth，
 * 但各自是一區：一個市場今天沒有家數，不能因為另一個市場有值就停止往回找。
 */
const breadthSection = (market) => ({
  has: (b) => Number.isFinite(b?.up),
  session: () => "open",
  // 第一輪還沒結算時只有批次、沒有這個市場的摘要：回一個空殼，讀取端才說得出「第一輪進行中」而不是「沒有快取」。
  pick: (m) => m?.breadth?.[market] || (m?.breadth ? { source: m.breadth.source, fetchedAt: m.breadth.fetchedAt ?? null } : null),
});
const SECTIONS = {
  sectors: { has: hasSectorValue, session: () => "open" },
  weights: { has: (b) => b?.items?.length > 0, session: () => "open" },
  futures: { has: (b) => b?.price > 0, session: (day) => futuresSession(day) },
  breadthTwse: breadthSection("twse"),
  breadthTpex: breadthSection("tpex"),
};
const sectionOf = (key, market) => (SECTIONS[key].pick ? SECTIONS[key].pick(market) : market?.[key]) || null;

/**
 * 往回找這一區最近一次有值的日子：盤中區塊有值，或收盤補抓有定案值（intraday 只留 36 小時）。
 * 今天的區塊沒有值、前幾天也都沒有時，回今天那一份（例如權重還沒算好），讓讀取端說明原因。
 */
async function latestSection(read, key, today) {
  let pending = null;
  for (let i = 0; i < KV_LOOKBACK_DAYS; i++) {
    const day = shiftDay(today, -i);
    if (isWeekend(day)) continue;
    const block = sectionOf(key, (await read(INTRADAY_PREFIX + day))?.market);
    if (SECTIONS[key].has(block)) {
      try { return { day, block, daily: await readDailyDoc(read, day) }; } catch (e) {
        if (!(e instanceof KvReadError)) throw e;
        return { day, block, daily: null, dailyError: e };
      }
    }
    if (day === today && block) pending = block;
    const daily = await readDailyDoc(read, day);
    if (FINAL[key]?.has(finalGet(daily?.final, key))) return { day, block: null, daily };
  }
  return { day: pending ? today : null, block: pending, daily: null };
}

/**
 * errors：資料那天與今天（不同天時）存下的失敗清單，原樣帶出，不合併、不挑主因；
 * 這次讀不到資料那天的 market-daily 另加一筆 kv。
 */
async function errorsFor(read, key, found, today, now) {
  const out = [];
  for (const day of new Set([found.day, today].filter(Boolean))) {
    out.push(...(sectionOf(key, (await read(INTRADAY_PREFIX + day))?.market)?.errors || []));
    if (day === found.day && found.dailyError) continue;
    out.push(...(finalGet((await readDailyDoc(read, day))?.final, key)?.errors || []));
  }
  if (found.dailyError) out.push({ source: "kv", error: found.dailyError.message, at: now.toISOString() });
  return out;
}

/**
 * 沒有今天的值時，前一交易日的值在時段內一律 stale（逐筆一起），不能看起來像今天的收盤；
 * 開盤前前一日本來就是最新值，所以 no_data_today 只在過了這一區的開盤時間才帶。
 */
async function sectionBlock(read, key, state, now, build) {
  try {
    const found = await latestSection(read, key, state.today);
    const out = { ...build(found), errors: await errorsFor(read, key, found, state.today, now) };
    if (found.day === state.today && found.block) return out;
    const session = SECTIONS[key].session(state.today);
    if (found.day && found.day !== state.today && state.marketDay === true && taipeiParts(now).minuteOfDay >= sessionOpenMinute(session)) {
      out.reason ||= "no_data_today";
    }
    const status = statusFor(null, state, now, { session, incomplete: out.status === "partial" });
    // 從來沒有值（漲跌家數還沒收集到）照 build 的 unavailable 說明原因，不改成 stale。
    if (status !== "stale" || out.status === "unavailable") return out;
    return { ...out, status, ...(out.items ? { items: out.items.map((it) => ({ ...it, status })) } : {}) };
  } catch (e) {
    return unavailableSection(e);
  }
}

function unavailableSection(e) {
  if (!(e instanceof KvReadError)) throw e;
  return { source: null, asOf: null, fetchedAt: null, status: "unavailable", day: null, reason: "kv_read_failed", errors: [{ source: "kv", error: e.message, at: null }] };
}

function missingBlock(day, state, now, extra = {}, session = "open") {
  return {
    source: null, asOf: null, fetchedAt: null,
    status: statusFor(null, state, now, { session }),
    day,
    reason: !day ? "no_cached_data" : day === state.today ? "no_data_today" : "cache_expired",
    ...extra,
  };
}

const blockMeta = (block, status) => ({ source: block.source, asOf: block.asOf || null, fetchedAt: block.fetchedAt || null, status });

const finalValue = (key, daily, day) => (daily?.day === day && FINAL[key].has(finalGet(daily.final, key)) ? finalGet(daily.final, key) : null);

/**
 * 時段外逐筆不會是 stale：保留舊值、最後一次抓取失敗的那幾檔照樣 closed 帶 error（errorCodes），
 * 收盤後沒更新是正常的。整塊 stale／suspect 時逐筆跟著整塊，不顯示成正常收盤。
 */
function rollupItems(blockStatus, items, state, now, { today = true, itemErrors = null, incomplete = () => false } = {}) {
  const marked = items.map((it) => ({ ...it, status: statusFor(today ? it : null, state, now, { incomplete: incomplete(it) }) }));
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

const SECTOR_INTRADAY_FIELDS = ["prevClose", "open", "high", "low"];
const SECTOR_OFFICIAL_FIELDS = ["change", "changePct"];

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

/**
 * MI_INDEX 以名稱為 key、MIS 以代碼為 key。只有代碼→名稱確定（MIS 給的、或前一日同一代碼存下的）才換官方收盤值；
 * 對不上就保留盤中最後一筆、整塊 partial，不拿官方多出來的列去猜是哪一檔。
 * 名冊用收盤補抓存的那一份，補抓判斷定案與這裡才不會各算各的。
 */
function sectorsBlock(block, day, daily, state, now) {
  const final = finalValue("sectors", daily, day);
  const items = sectorItems(block);
  const itemErrors = sectorErrors(block);
  const itemErrorsOut = itemErrors ? { itemErrors } : {};
  if (!items.length && !final) return missingBlock(day, state, now, { items: [], ...itemErrorsOut });
  if (items.length && day === state.today && isLiveSession(state, now)) {
    const live = statusFor(block, state, now);
    return { ...blockMeta(block, live), day, ...rollupItems(live, items, state, now, { itemErrors }) };
  }
  // 以下是已定型的值（收盤後，或前一交易日的值；後者在時段內由 sectionBlock 改成 stale）。
  const settle = (incomplete) => statusFor(null, state, now, { live: false, incomplete });
  const unofficial = (it) => ({ ...it, source: block.source, status: settle(true), finalized: false });
  if (!final) {
    return { ...blockMeta(block, settle(true)), day, finalized: false, finalReason: FINAL_PENDING.sectors, ...itemErrorsOut, items: items.map(unofficial) };
  }
  const roster = daily?.sectorRoster || sectorRoster(block);
  const byCode = new Map(items.map((it) => [it.code, it]));
  const merged = [];
  const used = new Set();
  for (const { code, name } of roster) {
    const it = byCode.get(code);
    byCode.delete(code);
    const f = name ? final.items[name] : null;
    if (f) { merged.push({ ...closedSectorItem(it, f, final, block, day), code, name }); used.add(name); }
    else if (it) merged.push(unofficial(it));
  }
  for (const it of byCode.values()) merged.push(unofficial(it));
  for (const [name, f] of Object.entries(final.items)) if (!used.has(name)) merged.push({ ...closedSectorItem(null, f, final, block, day), code: null, name });
  for (const it of merged) if (it.source === final.source) it.status = settle(!it.finalized);
  const gaps = sectorGaps(final.items, roster);
  const notes = [
    gaps.length ? `${gaps.join("、")} 在證交所 MI_INDEX 對不到收盤列或缺漲跌，${closeRetryNote(day, state, now)}` : null,
    merged.some((it) => it.source === final.source && !it.finalized) ? "有官方收盤值的類股裡，部分欄位不是官方值或缺值，看各檔 note／missing。" : null,
  ].filter(Boolean);
  if (!notes.length) return { ...blockMeta(final, settle(false)), day, finalized: true, items: merged };
  return { ...blockMeta(final, settle(true)), day, finalized: false, finalReason: notes.join(""), items: merged };
}

function weightsBlock(block, day, state, now) {
  const base = { method: "estimate", note: WEIGHTS_NOTE };
  if (!block) return missingBlock(day, state, now, { ...base, items: [] });
  // 權重沒有收盤來源，時段外就是 closed；有個股算不出貢獻點數（沒有價格或昨收）才是 partial。
  const today = day === state.today;
  const status = statusFor(today ? block : null, state, now);
  if (!block.items?.length) {
    return {
      ...blockMeta(block, status),
      ...base, day, items: [],
      reason: block.reason === "weights_not_prepared" ? "今天的權重還沒算好（每天 08:00 由排程向證交所 openapi 取得）。" : day === state.today ? "no_data_today" : "no_cached_data",
    };
  }
  const { source, asOf, fetchedAt, status: _stored, errors: _errors, method, items, ...fields } = block;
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
  const final = finalValue("futures", daily, day);
  if (!block?.price && !final) return missingBlock(day, state, now, {}, futuresSession(state.today));
  const session = futuresSession(day, final?.contractMonth || block?.contractMonth || null);
  const closeTime = futuresCloseLabel(session);
  const contract = { ...contractFields(block?.contractMonth, block?.contract ?? null, block?.name ?? null, day), closeTime };
  // 09:00 前只有盤前排程在寫，每 5 分鐘一格，放寬到盤前的間隔才算 stale。
  const fetchedAt = Date.parse(block?.fetchedAt || "");
  const staleAfterMs = Number.isFinite(fetchedAt) && taipeiParts(new Date(fetchedAt)).minuteOfDay < OPEN_MINUTE ? PRE_OPEN_STALE_MS : undefined;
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
  // 以下是已定型的值（收盤後，或前一交易日的值；後者在時段內由 sectionBlock 改成 stale）。
  const settle = (incomplete) => statusFor(null, state, now, { live: false, incomplete });
  if (!final) {
    return {
      ...blockMeta(block, settle(true)),
      day, ...contract, finalized: false, finalReason: FINAL_PENDING.futures, ...intraday,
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

// 一輪 5 分鐘；來源時間連兩輪沒前進才算 stale。
const BREADTH_STALE_AFTER_MS = 12 * 60 * 1000;
const BREADTH_NOTE = "盤中是 MIS 個股報價分批統計（普通股：4 位數代號，上市約 11 批、上櫃約 9 批，每 5 分鐘一輪），windowStart～windowEnd 是這一輪各批 MIS 資料時間的最早與最晚，fetchedAt 是抓取時間；漲停／跌停以 MIS 的漲跌停價判斷，也算在上漲／下跌裡。收盤後換成證交所 MI_INDEX 與櫃買中心公布的家數（finalized true）。";
const BREADTH_KEYS = { twse: "breadthTwse", tpex: "breadthTpex" };

/**
 * 一個市場的家數（block 是 intraday 的 market.breadth.<市場>）。盤中與否一律照 isLiveSession（行事曆 unknown 時看時鐘），收盤後才標 closed。
 * 盤中：來源時間超過 12 分鐘沒前進就是 stale。收盤後：有官方家數就 closed／finalized；
 * 還沒有就沿用盤中最後一輪，標 partial 附 finalReason，但最後一輪的來源時間早於收盤前 12 分鐘時是 stale。
 * 退回前一交易日、失敗清單（errors）與 no_data_today 由 sectionBlock 處理，跟其他區同一套。
 */
function breadthMarket(market, block, day, daily, state, now) {
  const hasLive = Number.isFinite(block?.up);
  const liveSession = day === state.today && isLiveSession(state, now);
  const final = day ? finalValue(BREADTH_KEYS[market], daily, day) : null;
  if (liveSession && hasLive) return { ...block, status: statusFor(block, state, now, { staleAfterMs: BREADTH_STALE_AFTER_MS }), day };
  if (!liveSession && final) return { ...final, status: statusFor(null, state, now, { live: false }), day, expected: block?.expected ?? null, finalized: true };
  if (!liveSession && hasLive) {
    const closedAt = new Date(`${day}T13:30:00+08:00`);
    const status = statusFor(block, state, now, { live: false, incomplete: true, closedAt, staleAfterMs: BREADTH_STALE_AFTER_MS });
    return { ...block, status, day, finalized: false, finalReason: FINAL_PENDING[BREADTH_KEYS[market]] };
  }
  return {
    source: block?.source ?? null,
    asOf: null,
    fetchedAt: block?.fetchedAt ?? null,
    status: liveSession || (!day && isLiveSession(state, now)) ? "unavailable" : "closed",
    day: day || null,
    reason: block?.reason || (block ? "first_round_in_progress" : "no_cached_data"),
    ...(block?.failedBatches ? { failedBatches: block.failedBatches } : {}),
  };
}

async function breadthBlock(read, state, now) {
  const out = { note: BREADTH_NOTE };
  for (const m of MARKETS) {
    out[m] = await sectionBlock(read, BREADTH_KEYS[m], state, now, (f) => breadthMarket(m, f.block, f.day, f.daily, state, now));
  }
  return out;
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
  if (sections.includes("sectors")) out.sectors = await sectionBlock(read, "sectors", state, now, (f) => sectorsBlock(f.block, f.day, f.daily, state, now));
  if (sections.includes("weights")) out.weights = await sectionBlock(read, "weights", state, now, (f) => weightsBlock(f.block, f.day, state, now));
  if (sections.includes("futures")) {
    // 收盤基差要用加權指數；它讀不到只讓收盤基差缺值，期貨本身照給。
    const twse = await latestMarket(read, "twse", state.today).catch((e) => { if (e instanceof KvReadError) return {}; throw e; });
    out.futures = await sectionBlock(read, "futures", state, now, (f) => futuresBlock(f.block, f.day, f.daily, state, now, twse.block));
  }
  if (sections.includes("breadth")) out.breadth = await breadthBlock(read, state, now);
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
