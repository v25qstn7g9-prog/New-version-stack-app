/**
 * functions/market-snapshot.js — 大盤指數與成交量：排程寫 KV、MCP 工具只讀 KV。
 *
 * KV（health_kv）：
 *   intraday:<day>.market   盤中每分鐘那一次寫入裡順便帶（不增加寫入次數）：
 *                           { v, twse, tpex }，各含指數欄位與 turnover [[HH:MM, 張, 筆], ...]
 *   market-daily:<day>      { v, day, calendar, prev5:{ twse, tpex }, final:{ twse } }
 *                           08:00 寫一次（休市平日只記行事曆）；08:30–08:50 只在前 5 日不齊時補；
 *                           收盤後拿到當日 MI_5MINS 再寫一次。正常一天 2 次，最多 5 次。
 *
 * 資料只供個人使用，不轉散布。
 */
import { marketClosedStatus } from "./market-calendar.js";
import {
  taipeiParts, labelToMinute, marketState, freshness, parseMisIndices, mergeMarketMinute,
  parseMi5Rwd, parseMi5OpenApi, rowAt, turnoverComparison, MIS_CHANNELS,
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
const MAX_LOOKBACK_DAYS = 14;
const MAX_MI5_FETCHES = 6;
// 證交所 rwd 短時間連打會被暫時封鎖 IP，循序且間隔送出。
const TWSE_GAP_MS = 2500;
const FETCH_TIMEOUT_MS = 8000;
const CLOSE_MINUTE = 13 * 60 + 30;
const PRE_OPEN_RETRY_EVERY = 10;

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

// ── MIS：盤中每分鐘一次批次（t00 + o00）────────────────────────

export async function fetchMisIndices(today, { fetchImpl = fetch } = {}) {
  try {
    const { json } = await fetchJson(MIS_URL, { fetchImpl, headers: { referer: MIS_REFERER } });
    return parseMisIndices(json, today);
  } catch (e) {
    const error = errText(e);
    return { twse: { error }, tpex: { error } };
  }
}

export function mergeMarket(prev, parsed, now) {
  return {
    v: 1,
    twse: mergeMarketMinute(prev?.twse, parsed?.twse, now),
    tpex: mergeMarketMinute(prev?.tpex, parsed?.tpex, now),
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
  if (cal.closed === true || prevTwse?.comparisonDays >= PREV_DAYS) {
    if (calendarChanged) await writeDaily(env, doc);
    return { ok: true, skipped: cal.closed === true ? "holiday" : "already_prepared", wrote: calendarChanged };
  }
  const { block, fetches } = await collectPrev5(env, p.day, prevTwse, now, deps);
  const improved = block.comparisonDays > (prevTwse?.comparisonDays || 0);
  if (!improved && prevTwse && !calendarChanged) return { ok: true, comparisonDays: block.comparisonDays, fetches, error: block.error || null, wrote: false };
  doc.prev5 = { twse: improved || !prevTwse ? block : prevTwse, tpex: TPEX_PREV5 };
  await writeDaily(env, doc);
  return { ok: true, comparisonDays: doc.prev5.twse.comparisonDays, fetches, error: block.error || null, wrote: true };
}

/** 盤前 08:30–08:59：前 5 日還不齊時每 10 分鐘補一次（只打 MI_5MINS）。 */
export async function runPreOpen(env, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  if (taipeiParts(now).minuteOfDay % PRE_OPEN_RETRY_EVERY !== 0) return { ok: true, skipped: "not_retry_minute" };
  return prepareMarketDaily(env, { ...deps, now: () => now });
}

/** 收盤後（14:00 與 15:00–19:30 每 30 分）：當日 MI_5MINS 還沒拿到就再試，拿到就寫一次。 */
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
  const got = await fetchMi5(p.day, deps.fetchImpl || fetch);
  if (got.noData) return { ok: true, skipped: "not_published_yet" };
  if (got.error) return { ok: false, error: got.error };
  const last = got.minutes[got.minutes.length - 1];
  doc.final = {
    ...(doc.final || {}),
    twse: {
      source: MI5_SOURCE,
      asOf: new Date(`${p.day}T${last[0]}:00+08:00`).toISOString(),
      fetchedAt: now.toISOString(),
      status: "ok",
      cumLots: last[1],
      cumTrades: last[2],
      cumValueMillion: last[3],
      minutes: got.minutes,
    },
  };
  await writeDaily(env, doc);
  return { ok: true, filled: p.day, cumValueMillion: last[3] };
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
