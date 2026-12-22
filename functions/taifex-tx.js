/**
 * taifex-tx.js — 台指期近月（TX）報價
 *
 * 1. 即時價：期交所成交資料經 Yahoo 奇摩股市轉載（WTX&，交易所標示 TFE）。
 *    期交所自己的行情網站不接受 Cloudflare 主機連線，所以不走 MIS。
 *    報價時間必須落在「目前盤別」（或剛收盤的那一盤），否則不當成今天的價。
 * 2. 退回官方日報（futDailyMarketReport）：只查「已經收盤」的日盤。
 *    盤中查當天日報會拿到跟即時盤對不上的數字（2026-12-18 盤中回 40,075，
 *    實際約 38,570），所以盤中絕不查當天。退回時一律標 stale，讓前端與 MCP
 *    知道這不是目前盤別的價格。
 * 不估算、不補價；兩邊都拿不到就回 ok:false。
 */

import { taifexDayStatus } from "./taifex-calendar.js";

const VERSION = "2.1-official-session-calendar";
const TPE = 8 * 3600e3;
const DAY = 86400e3;
const MIN = 60e3;
const LIVE_MAX_AGE_MS = 10 * MIN;
export const YAHOO_TX_URL = "https://tw.stock.yahoo.com/_td-stock/api/resource/StockServices.stockList;fields=avgPrice%2Corderbook;symbols=WTX%26?intl=tw&lang=zh-Hant-TW&region=TW";
const LIVE_SOURCE = "期交所行情（Yahoo 奇摩股市即時轉載）";
const REPORT_SOURCE = "TAIFEX 官方每日行情";

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store, no-cache, must-revalidate",
      "pragma": "no-cache",
      "x-content-type-options": "nosniff",
    },
  });
}

// 台北日期的 00:00（UTC 毫秒）
const tpeMidnight = (ms) => { const t = ms + TPE; return t - (t % DAY) - TPE; };
const dayStatus = (midnight) => taifexDayStatus(new Date(midnight + TPE));
const ymd = (midnight) => new Date(midnight + TPE).toISOString().slice(0, 10).replace(/-/g, "/");
function lookupBusinessDay(midnight, step) {
  for (let x = midnight + step * DAY, i = 0; i < 30; i++, x += step * DAY) {
    const status = dayStatus(x);
    if (status === "unknown") return null;
    if (status === "business") return x;
  }
  return null;
}

// 夜盤從營業日下午開始，隔天即使放假仍交易到 05:00，並歸到下一個營業日。
export function sessionAt(nowMs) {
  const today = tpeMidnight(nowMs), todayStatus = dayStatus(today);
  const closed = (kind) => ({ kind, open: kind === "calendar_unknown" ? null : false, tradeDay: null });
  if (todayStatus === "unknown") return closed("calendar_unknown");
  const minute = (nowMs - today) / MIN;
  if (todayStatus === "holiday" && minute >= 5 * 60) return closed("holiday");
  const windows = [];
  for (let k = -4; k <= 0; k++) {
    const d = today + k * DAY;
    if (dayStatus(d) !== "business") continue;
    windows.push({ kind: "day", start: d + (8 * 60 + 45) * MIN, end: d + (13 * 60 + 45) * MIN, tradeDay: d });
    const nightStart = d + 15 * 60 * MIN;
    if (nightStart <= nowMs) {
      const tradeDay = lookupBusinessDay(d, 1);
      windows.push({ kind: "night", start: nightStart, end: d + 29 * 60 * MIN, tradeDay });
    }
  }
  const w = windows.filter((x) => x.start <= nowMs).sort((a, b) => b.start - a.start)[0];
  if (todayStatus === "holiday" && (!w || w.end <= nowMs)) return closed("holiday");
  if (!w) return closed("closed");
  if (w.tradeDay === null) return closed("calendar_unknown");
  return { ...w, open: nowMs < w.end };
}

// 報價時間要落在目前這一盤：開盤中最多 10 分鐘前，收盤後不早於這一盤開始。
export function liveIsCurrent(quoteMs, win, nowMs) {
  if (win.tradeDay == null || !Number.isFinite(quoteMs) || quoteMs > nowMs + MIN) return false;
  if (quoteMs < win.start - 15 * MIN) return false;
  return win.open ? nowMs - quoteMs <= LIVE_MAX_AGE_MS : quoteMs <= win.end + 10 * MIN;
}

// 近月：結算日（第三個星期三）還沒過的最近一個月
const TX_EXPIRY_EXCEPTIONS = {
  // 2026 Lunar New Year adjusted TX settlement (台期交字第1140202563號).
  "2026-2": 23,
  // 2027 Mid-Autumn Festival, TAIFEX trading calendar:
  // https://www.taifex.com.tw/file/taifex/eng/eng4/2027Calendar_en.pdf
  "2027-9": 16,
};
function settleDay(y, m) {
  const exception = TX_EXPIRY_EXCEPTIONS[`${y}-${m}`];
  if (exception != null) return exception;
  const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  return 1 + ((3 - first + 7) % 7) + 14;
}
export function nearExpiry(midnight) {
  const t = new Date(midnight + TPE);
  let y = t.getUTCFullYear(), m = t.getUTCMonth() + 1;
  if (t.getUTCDate() > settleDay(y, m)) { m += 1; if (m > 12) { m = 1; y += 1; } }
  return `${y}${String(m).padStart(2, "0")}`;
}

const yNum = (v) => {
  const raw = v && typeof v === "object" ? v.raw : v;
  if (raw == null || String(raw).trim() === "") return null;
  const n = Number(String(raw).replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
};

export function parseYahooTx(rows, win) {
  const r = Array.isArray(rows) ? rows.find((x) => x?.symbol === "WTX&" && x?.exchange === "TFE") : null;
  if (!r) return null;
  const price = yNum(r.price), prevClose = yNum(r.regularMarketPreviousClose);
  const asOfMs = Date.parse(r.regularMarketTime || "");
  if (!price || !Number.isFinite(asOfMs)) return null;
  const change = prevClose ? price - prevClose : null;
  return {
    asOfMs,
    quote: {
      symbol: "TX", expiry: nearExpiry(win.tradeDay),
      open: yNum(r.regularMarketOpen), high: yNum(r.regularMarketDayHigh), low: yNum(r.regularMarketDayLow),
      price, prevClose, change,
      changePct: change != null ? Math.round((change / prevClose) * 10000) / 100 : null,
    },
  };
}

function cleanText(html) {
  return String(html || "")
    .replace(/<br\s*\/?\s*>/gi, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#9650;|▲/g, "▲")
    .replace(/&#9660;|▼/g, "▼")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function num(s) {
  if (s == null || !String(s).trim() || /^(?:-|--|—|N\/A)$/.test(String(s).trim())) return null;
  const n = Number(String(s ?? "").replace(/[,▲▼%+]/g, "").trim());
  return Number.isFinite(n) ? n : null;
}
export function parseTxRows(html) {
  const rows = [];
  for (const tr of String(html).matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => cleanText(m[1]));
    if (cells.length < 8) continue;
    if (cells[0] !== "TX" || !/^\d{6}$/.test(cells[1])) continue;
    const change = num(cells[6]), changePct = num(cells[7]);
    rows.push({
      symbol: "TX", expiry: cells[1],
      open: num(cells[2]), high: num(cells[3]), low: num(cells[4]),
      price: num(cells[5]),
      change: String(cells[6]).includes("▼") && change != null ? -Math.abs(change) : change,
      changePct: String(cells[7]).includes("▼") && changePct != null ? -Math.abs(changePct) : changePct,
      raw: cells.slice(0, 10),
    });
  }
  return rows;
}

async function timedFetch(fetchImpl, url, init, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try { return await fetchImpl(url, { ...init, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

async function fetchLive(fetchImpl, win) {
  const res = await timedFetch(fetchImpl, YAHOO_TX_URL, {
    headers: { accept: "application/json", "user-agent": "Mozilla/5.0 (compatible; StockTracker/4.7)" },
  }, 5000);
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  return parseYahooTx(await res.json(), win);
}

async function fetchReport(fetchImpl, queryDate) {
  const body = new URLSearchParams({
    queryType: "2", marketCode: "0", dateaddcnt: "", commodity_id: "TX", commodity_id2: "",
    queryDate, MarketCode: "0", commodity_idt: "TX", commodity_id2t: "",
  });
  const res = await timedFetch(fetchImpl, "https://www.taifex.com.tw/cht/3/futDailyMarketReport", {
    method: "POST",
    body,
    headers: {
      "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
      "accept": "text/html,application/xhtml+xml",
      "user-agent": "Mozilla/5.0 (compatible; StockTracker/4.7)",
    },
  }, 7000);
  if (!res.ok) throw new Error(`TAIFEX HTTP ${res.status}`);
  return parseTxRows(await res.text()).filter((row) => row.price > 0);
}

// 最近一個「已經收盤」的日盤；盤中的當天不算。
function lastFinishedDayMidnight(nowMs) {
  const d = tpeMidnight(nowMs);
  if (dayStatus(d) === "business" && nowMs >= d + (13 * 60 + 45) * MIN) return d;
  return lookupBusinessDay(d, -1);
}

const sessionName = (win) => win.kind === "night" ? "after_hours" : win.kind === "day" ? (win.open ? "regular" : "regular_closed") : win.kind;

// Session-specific quotes for the holdings panel. The existing single-quote
// response remains available to the forecast panel and MCP.
export function holdingsTxSchedule(nowMs) {
  const today = tpeMidnight(nowMs);
  const business = dayStatus(today) === "business";
  const dayStart = today + 525 * MIN;
  const nightStart = today + 900 * MIN;
  const prior = lookupBusinessDay(today, -1);
  const day = business && nowMs >= dayStart ? today : prior;
  const night = business && nowMs >= nightStart ? today : prior;
  const tradeDay = night == null ? null : lookupBusinessDay(night, 1);
  const windows = {
    day: day == null ? null : { start: day + 525 * MIN, end: day + 825 * MIN, tradeDay: day },
    night: tradeDay == null ? null : { start: night + 900 * MIN, end: night + 1740 * MIN, tradeDay },
  };
  const nightCutoff = windows.night ? windows.night.end + 20 * MIN : 0;
  const polling = (business && nowMs >= dayStart) || nowMs < nightCutoff;
  const nextTick = nowMs + 15000;
  const nextBusiness = lookupBusinessDay(today, 1);
  const nextDayStart = business && nowMs < dayStart ? dayStart
    : nextBusiness == null ? null : nextBusiness + 525 * MIN;
  const cutoff = business && nowMs >= dayStart ? today + (24 * 60 + 320) * MIN : nightCutoff;
  return { windows, nextPollAt: polling && nextTick < cutoff ? nextTick : nextDayStart,
    pollUntil: polling ? cutoff : null, nextDayStart };
}

const sessionReports = new Map();
async function holdingsTxReport(fetchImpl, kind, win) {
  const reportDate = ymd(win.tradeDay);
  const startDate = ymd(tpeMidnight(win.start));
  const key = `${kind}:${reportDate}`;
  if (fetchImpl === fetch && sessionReports.has(key)) return sessionReports.get(key);
  const marketCode = kind === "day" ? "0" : "1";
  const query = new URLSearchParams({ queryType: "2", marketCode, MarketCode: marketCode,
    queryDate: reportDate, commodity_id: "TX", commodity_idt: "TX" });
  const response = await timedFetch(fetchImpl, `https://www.taifex.com.tw/cht/3/futDailyMarketReport?${query}`, {
    headers: { accept: "text/html" },
  }, 5000);
  if (!response.ok) return null;
  const html = await response.text();
  const label = kind === "day" ? "一般交易時段行情表" : "盤後交易時段行情表";
  // The exchange can return a different day's report when a requested one isn't published.
  const headings = [...html.matchAll(/(\d{4}\/\d{2}\/\d{2})[^<>]{0,120}?(一般交易時段行情表|盤後交易時段行情表)/g)];
  if (!headings.some(([, date, title]) => date === startDate && title === label)) return null;
  const quote = parseTxRows(html).filter(row => row.price > 0).sort((a, b) => a.expiry.localeCompare(b.expiry))[0];
  if (!quote) return null;
  const result = { quote, source: REPORT_SOURCE, asOf: null, tradeDate: reportDate, status: "closed" };
  if (fetchImpl === fetch) {
    if (sessionReports.size >= 12) sessionReports.delete(sessionReports.keys().next().value);
    sessionReports.set(key, result);
  }
  return result;
}

async function holdingsTxResponse(fetchImpl, nowMs) {
  const { windows, nextPollAt, pollUntil, nextDayStart } = holdingsTxSchedule(nowMs);
  const newest = [windows.night, windows.day].filter(Boolean).sort((a, b) => b.start - a.start)[0];
  const { day, night } = windows;
  const yahoo = newest && nowMs < newest.end + 20 * MIN
    ? fetchLive(fetchImpl, newest).catch(() => null) : Promise.resolve(null);
  const session = async (kind, win) => {
    if (!win) return null;
    const open = nowMs < win.end;
    const report = open ? Promise.resolve(null) : holdingsTxReport(fetchImpl, kind, win).catch(() => null);
    const live = win === newest ? await yahoo : null;
    if (live && live.asOfMs >= win.start && live.asOfMs <= win.end
        && liveIsCurrent(live.asOfMs, { ...win, open }, nowMs)) {
      return await report || { quote: live.quote, asOf: new Date(live.asOfMs).toISOString(),
        tradeDate: ymd(win.tradeDay), source: LIVE_SOURCE, status: open ? "live" : "last" };
    }
    return await report || { tradeDate: ymd(win.tradeDay), status: open ? "waiting" : "unavailable" };
  };
  const [dayQuote, nightQuote] = await Promise.all([session("day", day), session("night", night)]);
  return jsonResponse({ ok: true, day: dayQuote, night: nightQuote, nextPollAt, pollUntil, nextDayStart });
}

export async function onRequestGet(opts = {}) {
  const fetchImpl = typeof opts?.fetchImpl === "function" ? opts.fetchImpl : fetch;
  const nowMs = Number.isFinite(opts?.now) ? opts.now : Date.now();
  if (opts.request && new URL(opts.request.url).searchParams.get("view") === "holdings") {
    return holdingsTxResponse(fetchImpl, nowMs);
  }
  const win = sessionAt(nowMs);
  const base = {
    version: VERSION,
    proxyFor: "*TXFF",
    session: sessionName(win),
    marketOpen: win.open,
    sessionTradeDate: win.tradeDay == null ? null : ymd(win.tradeDay),
    fetchedAt: new Date(nowMs).toISOString(),
  };
  if (win.kind === "calendar_unknown") {
    return jsonResponse({ ok: false, ...base, error: "期交所行事曆未涵蓋本盤別，無法確認交易日" }, 503);
  }
  let liveError = win.kind === "holiday" ? "期交所休市" : null;
  if (win.tradeDay != null) try {
    const live = await fetchLive(fetchImpl, win);
    if (live && liveIsCurrent(live.asOfMs, win, nowMs)) {
      return jsonResponse({
        ok: true, ...base,
        source: LIVE_SOURCE,
        note: "台指期近月（WTX&）即時成交價；報價時間已確認屬於目前盤別",
        live: true, stale: false, isDelayedReport: false, reportIsExpected: true,
        timestampKnown: true, asOf: new Date(live.asOfMs).toISOString(),
        queryDate: ymd(win.tradeDay),
        quote: live.quote,
      });
    }
    liveError = live ? `即時報價時間 ${new Date(live.asOfMs).toISOString()} 不屬於目前盤別` : "即時報價沒有台指期近月";
  } catch (e) {
    liveError = String(e?.message || e);
  }

  const first = lastFinishedDayMidnight(nowMs);
  const candidates = [];
  for (let x = first; x != null && candidates.length < 5; x = lookupBusinessDay(x, -1)) candidates.push(x);
  for (const d of candidates) {
    let rows;
    try { rows = await fetchReport(fetchImpl, ymd(d)); } catch { continue; }
    if (!rows.length) continue;
    rows.sort((a, b) => a.expiry.localeCompare(b.expiry));
    // 只有「剛收盤的就是這個日盤、而且日報就是那一天」才算目前盤別的價格。
    const current = win.kind === "day" && !win.open && d === win.tradeDay;
    return jsonResponse({
      ok: true, ...base,
      source: REPORT_SOURCE,
      note: current ? "官方日報：今天日盤收盤" : `官方日報：${ymd(d)} 日盤收盤，不是目前盤別的即時價`,
      live: false, stale: !current, isDelayedReport: !current, reportIsExpected: current,
      staleReason: current ? null : liveError,
      timestampKnown: false, asOf: null,
      queryDate: ymd(d),
      quote: rows[0],
      contracts: rows.slice(0, 6),
    });
  }
  return jsonResponse({ ok: false, ...base, error: "台指期暫無可確認的報價", liveError }, 502);
}
