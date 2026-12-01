/**
 * functions/market-snapshot.js — 大盤指數與成交量：排程寫 KV、MCP 工具只讀 KV。
 *
 * KV（health_kv）：
 *   intraday:<day>.market   盤中每分鐘那一次寫入裡順便帶（不增加寫入次數）：
 *                           { v, twse, tpex, prep? }，各含指數欄位與 turnover [[HH:MM, 張, 筆], ...]；
 *                           prep = 盤中補建的 { calendar, prev5 }，讀取時與 market-daily 合併
 *   market-daily:<day>      { v, day, calendar, prev5:{ twse, tpex }, preOpen:{ twse, tpex }, final:{ twse } }
 *
 * 寫入上限只由排程時間（event.scheduledTime 的分鐘）決定，不靠讀回 KV 剛寫的值：KV 要 60 秒以上
 * 才全域可見，讀回的舊值只拿來合併，以及「內容沒變就不寫」（只會更少，不會更多）。
 * market-daily 一天的上限：
 *   - 08:00 準備（行事曆＋前 5 日）：排程一天一次 → ≤1
 *   - 盤前 08:30–08:59：只有 :30／:35／…／:55 這 6 個分鐘會做事並寫入 → ≤6；前 5 日補抓併在裡面
 *   - 盤中：補建只寫進 intraday 每分鐘那一次 put，不寫 market-daily；唯一例外是盤前行事曆失敗、
 *     盤中才查到休市，只在 :00／:30 補記（09:00–13:30）→ ≤10，已記過就不寫，實際 1 次
 *   - 收盤後：14:00 與 15:00–19:30 每 30 分，排程一天 11 次、每次最多寫 1 次 → ≤11
 * 開市日上限 1＋6＋11 = 18，正常 8 次（1＋6＋1）；休市平日上限 1＋6＋10＋11，實際 1 次。
 *
 * 所有寫入都是「讀 KV → 合併 → 寫回」：讀取丟例外或內容壞掉時這次整個不寫（見 KvReadError），
 * 讀取端則回 unavailable＋error，不當成沒有資料。
 *
 * 資料只供個人使用，不轉散布。
 */
import { calendarSession } from "./market-calendar.js";
import {
  taipeiParts, labelToMinute, minuteToLabel, marketState, freshness, isLiveSession, parseMisIndices, parsePreOpenMis,
  mergeMarketMinute, parseMi5Rwd, parseMi5OpenApi, minuteLookup, turnoverComparison, mi5Missing, priceChange, MIS_CHANNELS,
} from "./market-data.js";

// worker.js 用字串比對分派；wrangler.jsonc 兩處 triggers 必須完全一樣。
// 台北 08:30–08:59 盤前
export const PRE_OPEN_CRON = "30-59 0 * * MON-FRI";
// 台北 15:00–19:30 每 30 分鐘，盤後資料
export const EVENING_CRON = "*/30 7-11 * * MON-FRI";

export const SNAPSHOT_SECTIONS = ["state", "index"];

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
 *   盤前 MIS 1、收盤 MI_5MINS 1
 * 最壞是盤前那一分鐘：9＋3＋1 = 13。tests/market-snapshot.test.mjs 的預算測試以長假後＋行事曆全失敗驗證。
 */
export const SUBREQUEST_BUDGET = 13;
// 證交所 rwd 短時間連打會被暫時封鎖 IP，循序且間隔送出。
const TWSE_GAP_MS = 2500;
const FETCH_TIMEOUT_MS = 8000;
const OPEN_MINUTE = 9 * 60;
const CLOSE_MINUTE = 13 * 60 + 30;
const PREP_RETRY_EVERY = 10;
const PRE_OPEN_WRITE_EVERY = 5;
const CLOSED_RECORD_EVERY = 30;
// 盤前每 5 分鐘才寫一次，讀取端要放寬到兩次多才算 stale。
const PRE_OPEN_STALE_MS = 7 * 60 * 1000;

const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const MIS_URL = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${MIS_CHANNELS.twse}|${MIS_CHANNELS.tpex}&json=1&delay=0`;
const MIS_REFERER = "https://mis.twse.com.tw/stock/index.jsp";
const MI5_URL = (day) => `https://www.twse.com.tw/rwd/zh/afterTrading/MI_5MINS?date=${day.replace(/-/g, "")}&response=json`;
const MI5_OPENAPI_URL = "https://openapi.twse.com.tw/v1/exchangeReport/MI_5MINS";

const MI5_SOURCE = "twse-mi5mins";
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

async function fetchJson(url, { fetchImpl = fetch, headers = {} } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { signal: controller.signal, headers: { accept: "application/json", "user-agent": BROWSER_UA, ...headers } });
    if (!res.ok) throw new Error(`http_${res.status}`);
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error("not_json"); }
    return { json, lastModified: res.headers.get("last-modified") };
  } catch (e) {
    throw controller.signal.aborted ? new Error("timeout") : e;
  } finally {
    clearTimeout(timer);
  }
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
 * 前 5 日照 judgeCandidate：較舊的補建不採用，較新但天數較少的也不能蓋掉較完整的舊結果。
 */
function withPrep(daily, prep, day) {
  const base = daily?.day === day ? daily : { v: 1, day };
  if (!prep) return base;
  const out = { ...base };
  if (prep.calendar && base.calendar?.closed == null && (prep.calendar.closed != null || !base.calendar)) out.calendar = prep.calendar;
  // 未驗證的推論日也算缺：行事曆恢復後少一天但已驗證的結果，才蓋得掉先前湊滿五天的推論。
  const side = (doc) => ({ at: Date.parse(doc.prev5.twse?.fetchedAt || ""), missing: PREV_DAYS - Math.max(prev5Days(doc), 0) + unverifiedDays(doc.prev5.twse) });
  if (prep.prev5 && judgeCandidate(base.prev5 ? side(base) : null, side(prep)) === "take") out.prev5 = prep.prev5;
  return out;
}

function shiftDay(day, delta) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + delta * 86400000).toISOString().slice(0, 10);
}

function isWeekend(day) {
  const w = new Date(`${day}T00:00:00Z`).getUTCDay();
  return w === 0 || w === 6;
}

// ── MIS：t00 + o00 ───────────────────────────────────────────

async function fetchMis(today, parse, fetchImpl) {
  try {
    const { json } = await fetchJson(MIS_URL, { fetchImpl, headers: { referer: MIS_REFERER } });
    return parse(json, today);
  } catch (e) {
    const error = errText(e);
    return { twse: { error }, tpex: { error } };
  }
}

export const fetchMisIndices = (today, { fetchImpl = fetch } = {}) => fetchMis(today, parseMisIndices, fetchImpl);

/**
 * 盤中每分鐘只打一次 MIS：大盤 t00／o00 併進取價的同一批 ex_ch（quote.js 的 misTap），這裡解析共用的原始回應。
 * 取價那次 MIS 失敗就沿用它的原因，不另打；取價沒打 MIS（/quote 15 秒快取命中）才自己打一次大盤批次。
 */
export const MIS_INDEX_CHANNELS = [MIS_CHANNELS.twse, MIS_CHANNELS.tpex];
export async function misIndicesFromTap(tap, today, fetchFallback = fetchMisIndices) {
  if (tap?.json) return parseMisIndices(tap.json, today);
  if (tap?.error) {
    const error = errText(tap.error);
    return { twse: { error }, tpex: { error } };
  }
  return fetchFallback(today);
}
export const fetchPreOpenMis = (today, { fetchImpl = fetch } = {}) => fetchMis(today, parsePreOpenMis, fetchImpl);

export function mergeMarket(prev, parsed, now, prep = null) {
  const keptPrep = prep || prev?.prep;
  return {
    v: 1,
    twse: mergeMarketMinute(prev?.twse, parsed?.twse, now),
    tpex: mergeMarketMinute(prev?.tpex, parsed?.tpex, now),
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

async function readDaily(env, day) {
  const doc = await readJson(env, DAILY_PREFIX + day);
  return doc?.day === day ? doc : { v: 1, day };
}

async function prepareDoc(env, doc, p, now, deps) {
  const cal = await deps.runCalendar(p.day);
  // 行事曆這次抓不到（null）時不蓋掉已知的結果，也省一次寫入。
  const calendarChanged = doc.calendar?.closed !== cal.closed && (cal.closed != null || !doc.calendar);
  if (calendarChanged) doc.calendar = { closed: cal.closed, reason: cal.reason || null, source: cal.source || null, checkedAt: now.toISOString() };

  const prevTwse = doc.prev5?.twse;
  if (cal.closed === true || prev5Settled(prevTwse)) {
    return { changed: calendarChanged, skipped: cal.closed === true ? "holiday" : "already_prepared" };
  }
  let collected;
  try {
    collected = await collectPrev5(env, p.day, prevTwse, now, deps);
  } catch (e) {
    // 前幾天的 market-daily 讀不到：不知道哪些日子已完整，這次不動前 5 日，行事曆照記。
    if (!(e instanceof KvReadError)) throw e;
    return { changed: calendarChanged, error: e.message };
  }
  const { block, fetches } = collected;
  const info = { comparisonDays: block.comparisonDays, fetches, error: block.error || null };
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
  const { changed, ...info } = await prepareDoc(env, doc, p, now, deps);
  if (changed) await writeDaily(env, doc);
  return { ok: true, ...info, wrote: changed };
}

/**
 * 盤中排程每分鐘呼叫：今天的行事曆仍未知或前 5 日不齊時補建（還沒有任何行事曆紀錄時每分鐘、之後每 10 分鐘），
 * 否則整個盤中會一直停在 unknown／partial。不寫 KV：有進展就回 prep，由呼叫端併進
 * intraday:<day> 那一次寫入；收盤後 fillMarketClose 再落到 market-daily。已準備好只多一次 KV 讀取。
 */
export async function ensureMarketDaily(env, deps = {}) {
  deps = withRunCalendar(deps);
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  const p = taipeiParts(now);
  if (p.weekday === 0 || p.weekday === 6) return { ok: true, skipped: "weekend" };
  const done = (d) => d?.calendar?.closed === true || (d?.calendar?.closed === false && prev5Settled(d.prev5?.twse));
  let daily, prep;
  try {
    daily = await readJson(env, DAILY_PREFIX + p.day);
    if (done(daily)) return { ok: true, skipped: "already_prepared" };
    prep = (await readJson(env, INTRADAY_PREFIX + p.day))?.market?.prep || null;
  } catch (e) {
    // 不回 prep：讀不到既有結果時從零重建的 prep 會被 withPrep 當成較新的值，蓋掉較完整的前 5 日。
    return abortOnKvRead(e);
  }
  const doc = withPrep(daily, prep, p.day);
  if (done(doc)) return { ok: true, skipped: "already_prepared" };
  if (doc.calendar && scheduledMinute(deps, now) % PREP_RETRY_EVERY !== 0) return { ok: true, skipped: "retry_later" };
  const { changed, ...info } = await prepareDoc(env, doc, p, now, deps);
  return { ok: true, ...info, prep: changed ? { calendar: doc.calendar || null, prev5: doc.prev5 || null } : null };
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

/**
 * 盤前排程每分鐘都會叫，但只有排程分鐘 :30／:35／…／:55 做事：打一次 MIS 試撮、值有變才寫（≤6 次）。
 * 其他分鐘的結果反正不能寫，就連 MIS 也不打。08:00 沒準備好時每次都補行事曆／前 5 日，
 * 前 5 日不齊時在 :30／:40／:50 補，併在同一次寫入。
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

  const parsed = await (deps.fetchPreOpen || fetchPreOpenMis)(p.day, { fetchImpl: deps.fetchImpl || fetch });
  const fetchedAt = now.toISOString();
  const preOpen = {
    twse: mergePreOpenMarket(doc.preOpen?.twse, parsed?.twse, fetchedAt),
    tpex: mergePreOpenMarket(doc.preOpen?.tpex, parsed?.tpex, fetchedAt),
  };
  const preOpenChanged = ["twse", "tpex"].some((m) => preOpenKey(preOpen[m]) !== preOpenKey(doc.preOpen?.[m]));
  const result = { ok: true, trial: { twse: preOpen.twse.status, tpex: preOpen.tpex.status }, ...(prep.comparisonDays != null ? { comparisonDays: prep.comparisonDays } : {}) };
  if (!(prep.changed || preOpenChanged)) return { ...result, wrote: false };
  doc.preOpen = preOpen;
  await writeDaily(env, doc);
  return { ...result, wrote: true };
}

/**
 * 收盤後（14:00 與 15:00–19:30 每 30 分）：盤中補建的行事曆／前 5 日落到 market-daily，
 * 當日 MI_5MINS 還沒定案就再試。拿到不完整的報表或失敗都記下來，但不算完成；有變化才寫。
 */
export async function fillMarketClose(env, deps = {}) {
  deps = withRunCalendar(deps);
  const now = deps.now ? deps.now() : new Date();
  if (!env?.health_kv) return { ok: false, reason: "no_kv" };
  const p = taipeiParts(now);
  if (p.weekday === 0 || p.weekday === 6) return { ok: true, skipped: "weekend" };
  if (p.minuteOfDay < CLOSE_MINUTE) return { ok: true, skipped: "before_close" };
  let stored, prep;
  try {
    stored = await readDaily(env, p.day);
    prep = (await readJson(env, INTRADAY_PREFIX + p.day))?.market?.prep || null;
  } catch (e) {
    return abortOnKvRead(e);
  }
  const doc = withPrep(stored, prep, p.day);
  let changed = doc.calendar !== stored.calendar || doc.prev5 !== stored.prev5;
  if (doc.calendar?.closed == null) {
    const cal = await deps.runCalendar(p.day);
    if (cal?.closed != null) {
      doc.calendar = { closed: cal.closed, reason: cal.reason || null, source: cal.source || null, checkedAt: now.toISOString() };
      changed = true;
    }
  }
  const save = async (result) => {
    if (changed) await writeDaily(env, doc);
    return { ...result, wrote: changed };
  };
  if (doc.calendar?.closed === true) return save({ ok: true, skipped: "holiday" });

  const kept = doc.final?.twse;
  if (kept?.minutes?.length && !finalMissing(kept).length) return save({ ok: true, skipped: "already_filled" });
  const got = await fetchMi5(p.day, deps.fetchImpl || fetch);
  if (got.noData) return save({ ok: true, skipped: "not_published_yet" });
  const fetchedAt = now.toISOString();
  if (got.error) {
    // 先前拿到的不完整分鐘列仍比沒有好，留著；原因沒變就不寫，省寫入次數。
    if (kept?.error !== got.error) {
      doc.final = { ...(doc.final || {}), twse: { ...(kept || { source: MI5_SOURCE, status: "stale" }), fetchedAt, error: got.error } };
      changed = true;
    }
    return save({ ok: false, error: got.error });
  }
  const last = got.minutes[got.minutes.length - 1];
  const candidate = {
    source: MI5_SOURCE,
    asOf: new Date(minutesSourceMs(p.day, got.minutes)).toISOString(),
    fetchedAt,
    status: "ok",
    cumLots: last[1],
    cumTrades: last[2],
    cumValueMillion: last[3] ?? null,
    minutes: got.minutes,
  };
  const missing = finalMissing(candidate);
  if (missing.length) Object.assign(candidate, { status: "partial", missing, error: `mi5_incomplete:${missing.join(",")}` });
  // 先擋來源時間倒退（較舊的報表缺項再少也不用），再比缺項（較新但缺得多的不能蓋掉舊值）。
  const keptMissing = kept?.minutes?.length ? finalMissing(kept) : null;
  const verdict = judgeCandidate(
    keptMissing && { at: minutesSourceMs(p.day, kept.minutes), missing: keptMissing.length },
    { at: minutesSourceMs(p.day, got.minutes), missing: missing.length },
  );
  if (verdict === "take") {
    doc.final = { ...(doc.final || {}), twse: candidate };
    changed = true;
  } else {
    // 留下舊報表時，錯誤描述的是它自己缺什麼（也蓋掉先前抓取失敗的原因），不是被拒絕的那份。
    const keptError = `mi5_incomplete:${keptMissing.join(",")}`;
    if (kept.error !== keptError) {
      doc.final = { ...doc.final, twse: { ...kept, fetchedAt, error: keptError } };
      changed = true;
    }
  }
  if (missing.length) return save({ ok: true, partial: p.day, missing });
  return save({ ok: true, filled: p.day, cumValueMillion: last[3] });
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
