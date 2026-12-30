/**
 * quote.js — 4.7-quote-schedule-2
 *
 * Stability strategy for 漲跌幅:
 * 1. TWSE `y` is preferred prevClose (matches brokers); Yahoo is final fallback only.
 * 2. Edge-cache each symbol's prevClose for the calendar day so intermittent
 *    TWSE failures don't fall through to Yahoo's wrong previous bar.
 * 3. Yahoo may supply price, and only supplies prevClose when TWSE/cache are unavailable —
 *    and even then, derived from date-matched daily bars, not the raw
 *    meta.regularMarketPreviousClose field (observed stale for TW ETFs).
 * 4. Retry TWSE once for 500/502/503/504/522/524 (520 excluded — observed to
 *    fail identically on retry, so it only adds latency for this endpoint).
 * 5. ?debug=1 surfaces raw TWSE fields + which fallback path was used.
 * 6. Intraday responses use a 10s cache (shorter than the 15s client poll). After 13:45, closing checks can
 *    advance once per minute until 14:05; on-demand reads remain available.
 * 7. An intraday snapshot is never frozen as the final closing price.
 * 8. A small set of global symbols (US indices / FX) is also served, purely
 *    via Yahoo (TWSE has no such data) — used by the Trend Radar as an
 *    overnight leading signal ahead of the next TWSE session.
 */

import { fillFromFugle, fugleEnabledFor } from "./fugle-quote.js";

const SYMBOL_PATTERN = /^[0-9]{4,6}[A-Z]?$/;
const US_SYMBOL_PATTERN = /^[A-Z][A-Z0-9.-]{0,9}$/;
const QUOTE_VERSION = "4.7-quote-schedule-7-closing-sync";
// 比前端 15 秒輪詢短：快取時間記在回應組好之後，用 15 秒的話下一輪剛好還沒過期，會每隔一次拿到舊價。
const QUOTE_REFRESH_INTERVAL_MS = 10 * 1000;
const POST_CLOSE_CACHE_MS = 5 * 60 * 1000;
const QUOTE_AUTO_STOP_HOUR = 13;
const QUOTE_AUTO_STOP_MINUTE = 45;

// Overnight/global signals: not on TWSE, served straight from Yahoo Finance.
const GLOBAL_SYMBOLS = {
  SPX: "^GSPC",     // S&P 500 — 美股隔夜動能
  SOX: "^SOX",      // 費城半導體指數 — 台股電子權值股的傳統領先指標
  USDTWD: "TWD=X",  // 美元／新台幣匯率
};

function isGlobalSymbol(s) {
  return Object.prototype.hasOwnProperty.call(GLOBAL_SYMBOLS, s);
}

function isTwListedSymbol(s) {
  return SYMBOL_PATTERN.test(s);
}

function isUsEquitySymbol(s) {
  return US_SYMBOL_PATTERN.test(s) && !isGlobalSymbol(s) && s !== "TAIEX";
}

function isAllowedSymbol(s) {
  return s === "TAIEX" || isGlobalSymbol(s) || isTwListedSymbol(s) || isUsEquitySymbol(s);
}

function shouldAutoStopQuoteRequests(now = new Date()) {
  const t = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const minutes = t.getUTCHours() * 60 + t.getUTCMinutes();
  return minutes >= QUOTE_AUTO_STOP_HOUR * 60 + QUOTE_AUTO_STOP_MINUTE;
}

// Providers may publish the closing snapshot after the last intraday poll.
// Reconcile each minute through 14:05, then cache only briefly for readers
// opening the app later. This never changes the quote's own asOfDate.
function closingCheckpointMs(now = new Date()) {
  const day = taiwanDateStr(now);
  const start = Date.parse(day + 'T13:45:00+08:00');
  const end = Date.parse(day + 'T14:05:00+08:00');
  return Math.max(start, Math.min(Math.floor(now.getTime() / 60000) * 60000, end));
}

function isManualForceRefresh(url) {
  return String(url.searchParams.get("force") || "").toLowerCase() === "1";
}

// variant 讓擁有者（含富果備援）的回應跟家人的分開快取，家人不會拿到富果價。
function quoteCacheKey(symbols, day, variant = "") {
  const keySymbols = Array.isArray(symbols) ? [...new Set(symbols)].sort().join(",") : "";
  const v = variant ? `${variant}/` : "";
  return keySymbols ? `https://quote-cache.local/response/${QUOTE_VERSION}/${v}${day}/${encodeURIComponent(keySymbols)}` : null;
}

async function readQuoteResponseCache(symbols, day, variant = "") {
  const key = quoteCacheKey(symbols, day, variant);
  if (!key) return null;
  try {
    const hit = await caches.default.match(new Request(key));
    if (!hit) return null;
    return await hit.json();
  } catch {
    return null;
  }
}

async function writeQuoteResponseCache(symbols, day, payload, variant = "") {
  const key = quoteCacheKey(symbols, day, variant);
  if (!key || !payload || typeof payload !== "object") return;
  try {
    await caches.default.put(
      new Request(key),
      new Response(JSON.stringify(payload), {
        headers: {
          "content-type": "application/json",
          "cache-control": "public, max-age=86400, s-maxage=86400",
        },
      })
    );
  } catch {
    // cache is optional.
  }
}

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

function taiwanDateStr(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  return t.toISOString().slice(0, 10);
}

function isTaiwanTradingHours(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  const day = t.getUTCDay();
  if (day === 0 || day === 6) return false;
  const minutes = t.getUTCHours() * 60 + t.getUTCMinutes();
  return minutes >= 9 * 60 && minutes <= 13 * 60 + 45;
}

function isUsRegularTradingHours(d = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(d);
    const get = (type) => parts.find((p) => p.type === type)?.value;
    const weekday = get("weekday");
    if (weekday === "Sat" || weekday === "Sun") return false;
    const hour = Number(get("hour"));
    const minute = Number(get("minute"));
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return false;
    const mins = hour * 60 + minute;
    return mins >= 9 * 60 + 30 && mins <= 16 * 60 + 5;
  } catch {
    return false;
  }
}

async function fetchJson(url, timeoutMs = 7000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "accept": "application/json,text/plain,*/*",
        "user-agent": "Mozilla/5.0 (compatible; StockTracker/4.6-v2)",
        "referer": "https://mis.twse.com.tw/",
      },
    });

    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function firstNumber(s) {
  if (!s || s === "-") return NaN;

  const part = String(s)
    .split("_")
    .find((x) => x && x !== "-");

  const n = Number(part);

  return Number.isFinite(n) ? n : NaN;
}

export function parseTwseItem(item) {
  const prevClose = Number(item.y);

  if (!Number.isFinite(prevClose) || prevClose <= 0) {
    return null;
  }

  // 只用「真的成交過」的價格：z＝最近成交價；這一刻快照沒有 z 時用 pz（前一筆成交價）。
  // 以前會拿買賣價的中間值再四捨五入到小數 2 位，那是沒有成交過的價格（例如 58.65／58.70 → 58.68），已拿掉。
  // 兩個都沒有時先留空，讓下面改用 Yahoo 的成交價；Yahoo 也拿不到才退回最佳買價（bidFallback，真實掛單價、不做運算）。
  let price = NaN;
  let priceSource = null;
  const lastTrade = (v) => (v && v !== "-" && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : NaN);
  // 2026-10 起證交所把個股的最近成交移到 trade 物件（{t:"09:17:19", z:"107.2500", v, ft}），z／pz／tv 都是 "-"。
  let lastTradeAt = null;
  if (Number.isFinite(lastTrade(item.z))) {
    price = lastTrade(item.z);
    priceSource = "last";
  } else if (item.trade && typeof item.trade === "object" && Number.isFinite(lastTrade(item.trade.z))) {
    price = lastTrade(item.trade.z);
    priceSource = "last";
    lastTradeAt = /^\d{2}:\d{2}(:\d{2})?$/.test(String(item.trade.t || "")) ? String(item.trade.t) : null;
  } else if (Number.isFinite(lastTrade(item.pz))) {
    price = lastTrade(item.pz);
    priceSource = "last";
  }
  const bid = firstNumber(item.b), ask = firstNumber(item.a);
  const bidFallback = Number.isFinite(bid) && bid > 0 ? { price: bid, source: "bid" } : Number.isFinite(ask) && ask > 0 ? { price: ask, source: "ask" } : null;

  const tickMs = Number(item.tlong);

  const asOfDate = Number.isFinite(tickMs)
    ? new Date(tickMs).toISOString()
    : null;

  const high = Number(item.h);
  const low = Number(item.l);
  const volume = Number(item.v);
  return {
    prevClose,
    price: Number.isFinite(price) ? price : null,
    high: Number.isFinite(high) && high > 0 ? high : null,
    low: Number.isFinite(low) && low > 0 ? low : null,
    volume: Number.isFinite(volume) && volume >= 0 ? volume : null,
    priceSource,
    asOfDate,
    bidFallback,
    open: lastTrade(item.o),
    lastTradeAt,
  };
}

async function fetchTwseBatch(symbols, debug = false) {
  const exCh = symbols
    .map((s) => s === "TAIEX" ? "tse_t00.tw" : `tse_${s}.tw`)
    .join("|");

  const url =
    `https://mis.twse.com.tw/stock/api/getStockInfo.jsp` +
    `?ex_ch=${encodeURIComponent(exCh)}` +
    `&json=1` +
    `&delay=0` +
    `&_ts=${Date.now()}`;

  const data = await fetchJson(url, 4000);

  if (!data || !Array.isArray(data.msgArray)) {
    throw new Error("TWSE invalid response");
  }

  const quotes = {};

  for (const item of data.msgArray) {
    const rawSymbol = String(item.c || "");
    const symbol = rawSymbol === "t00" ? "TAIEX" : rawSymbol;

    if (!symbols.includes(symbol)) continue;

    const parsed = parseTwseItem(item);
    if (!parsed) continue;

    quotes[symbol] = {
      price: parsed.price,
      prevClose: parsed.prevClose,
      high: parsed.high,
      low: parsed.low,
      volume: parsed.volume,
      isStale: parsed.price == null,
      asOfDate: parsed.asOfDate,
      source: "TWSE",
      priceSource: parsed.priceSource,
      bidFallback: parsed.bidFallback,
      open: Number.isFinite(parsed.open) ? parsed.open : null,
      ...(parsed.lastTradeAt ? { lastTradeAt: parsed.lastTradeAt } : {}),
    };

    if (debug) {
      quotes[symbol].debug = {
        rawY: item.y,
        rawZ: item.z,
        rawTlong: item.tlong,
        rawA: item.a,
        rawB: item.b,
        rawO: item.o,
        rawH: item.h,
        rawL: item.l,
        rawV: item.v,
        rawN: item.n,
      };
    }
  }

  return quotes;
}

async function fetchTwseWithRetry(symbols, debug = false) {
  try {
    return await fetchTwseBatch(symbols, debug);
  } catch (e1) {
    const msg1 = String(e1?.message || e1);
    const httpMatch = msg1.match(/^HTTP (\d+)$/);
    const status = httpMatch ? Number(httpMatch[1]) : null;
    const retryableHttp = status != null && [500, 502, 503, 504, 522, 524].includes(status);
    const nonRetryableHttp = status != null && !retryableHttp;

    if (nonRetryableHttp) {
      throw new Error(`TWSE: ${msg1}`);
    }

    const started = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 250));

    try {
      return await fetchTwseBatch(symbols, debug);
    } catch (e2) {
      // 證交所偶爾連續回 502／503（2026-10-29 盤中實測）：失敗得快就再等一下試第三次，
      // 但整體要在 App 等待上限（9 秒）內，所以前兩次已經花超過 3 秒就不再試。
      const msg2 = String(e2?.message || e2);
      const status2 = Number((msg2.match(/^HTTP (\d+)$/) || [])[1]);
      if ([500, 502, 503, 504, 522, 524].includes(status2) && Date.now() - started < 3000) {
        await new Promise((resolve) => setTimeout(resolve, 700));
        try {
          return await fetchTwseBatch(symbols, debug);
        } catch (e3) {
          throw new Error(`TWSE: ${msg1}; retry: ${msg2}; retry2: ${e3?.message || e3}`);
        }
      }
      throw new Error(`TWSE: ${msg1}; retry: ${msg2}`);
    }
  }
}

function taipeiDateStr(unixSeconds) {
  const d = new Date((unixSeconds + 8 * 3600) * 1000);
  return d.toISOString().slice(0, 10);
}

// Global symbols (SPX/SOX/USDTWD) need "last completed session vs the one
// before it" — not the TW-stock logic below, which decides whether a daily
// bar is "today's" by matching it against taiwanDateStr(). That match is
// designed for TW-listed stocks (whose trading day IS the TW calendar day)
// and during TWSE's own 09:00–13:30 session it can never match a foreign
// index's bar (the US session for "today" in Taipei hasn't started yet), so
// the fallback branch it takes ends up setting *both* price and prevClose to
// the same latest close — a hard-coded 0.00% every single time, which is
// exactly what was showing up in the Trend Radar's overnight-signal card.
async function fetchGlobalDailyQuote(symbol) {
  const yahooSymbol = GLOBAL_SYMBOLS[symbol];
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?interval=1d&range=5d&_ts=${Date.now()}`;
  const json = await fetchJson(url, 6500);
  const r = json?.chart?.result?.[0];
  const timestamps = Array.isArray(r?.timestamp) ? r.timestamp : [];
  const closes = r?.indicators?.quote?.[0]?.close || [];
  const valid = [];
  for (let i = 0; i < Math.min(timestamps.length, closes.length); i++) {
    const c = Number(closes[i]);
    if (Number.isFinite(c) && c > 0) valid.push({ ts: Number(timestamps[i]), close: c });
  }
  if (valid.length < 2) throw new Error("Yahoo global: insufficient daily bars");
  const last = valid[valid.length - 1];
  const prev = valid[valid.length - 2];
  return {
    price: last.close,
    prevClose: prev.close,
    asOfDate: new Date(last.ts * 1000).toISOString(),
    source: "Yahoo-daily",
    intradayFresh: false,
    // 「上一個已收盤的美股交易日」本來就不會有台股時段的盤中資料；它是否過舊由 asOfDate 判斷，
    // 不能因為台股正在開盤就標成 stale（否則 13:25 鎖定明日預測時，美股／費半／匯率全被當成過期丟掉）。
    isGlobal: true,
  };
}

async function fetchYahooUsPrice(symbol) {
  const encoded = encodeURIComponent(symbol.replace(/\./g, "-"));
  const intradayUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encoded}?interval=1m&range=1d&includePrePost=true&_ts=${Date.now()}`;
  const dailyUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encoded}?interval=1d&range=5d&_ts=${Date.now()}`;

  const [intradayResult, dailyResult] = await Promise.allSettled([
    fetchJson(intradayUrl, 6500),
    fetchJson(dailyUrl, 6500),
  ]);

  let price = null;
  let high = null;
  let low = null;
  let priceAsOf = null;
  let latestTs = null;
  let meta = {};

  if (intradayResult.status === "fulfilled") {
    const r = intradayResult.value?.chart?.result?.[0];
    meta = r?.meta || {};
    const timestamps = Array.isArray(r?.timestamp) ? r.timestamp : [];
    const quote = r?.indicators?.quote?.[0] || {};
    const closes = quote.close || [];
    const highs = (quote.high || []).map(Number).filter((v) => Number.isFinite(v) && v > 0);
    const lows = (quote.low || []).map(Number).filter((v) => Number.isFinite(v) && v > 0);
    if (highs.length) high = Math.max(...highs);
    if (lows.length) low = Math.min(...lows);

    for (let i = Math.min(timestamps.length, closes.length) - 1; i >= 0; i--) {
      const c = Number(closes[i]);
      const ts = Number(timestamps[i]);
      if (Number.isFinite(c) && c > 0 && Number.isFinite(ts)) {
        price = c;
        latestTs = ts;
        priceAsOf = new Date(ts * 1000).toISOString();
        break;
      }
    }

    const metaPrice = Number(meta.regularMarketPrice);
    const metaTs = Number(meta.regularMarketTime);
    if (Number.isFinite(metaPrice) && metaPrice > 0 && Number.isFinite(metaTs) && (!latestTs || metaTs >= latestTs)) {
      price = metaPrice;
      latestTs = metaTs;
      priceAsOf = new Date(metaTs * 1000).toISOString();
    }
  }

  let prevClose = Number(meta.regularMarketPreviousClose ?? meta.chartPreviousClose);
  if (dailyResult.status === "fulfilled") {
    const r = dailyResult.value?.chart?.result?.[0];
    const dMeta = r?.meta || {};
    const closes = (r?.indicators?.quote?.[0]?.close || []).map(Number).filter((v) => Number.isFinite(v) && v > 0);
    if (!(Number.isFinite(prevClose) && prevClose > 0)) {
      prevClose = Number(dMeta.regularMarketPreviousClose ?? dMeta.chartPreviousClose);
    }
    if (!(Number.isFinite(prevClose) && prevClose > 0) && closes.length >= 2) {
      prevClose = closes[closes.length - 2];
    }
    if (!(Number.isFinite(price) && price > 0) && closes.length) {
      price = closes[closes.length - 1];
    }
  }

  if (!(Number.isFinite(price) && price > 0)) throw new Error("Yahoo US no price");

  const marketOpen = isUsRegularTradingHours();
  const ageMs = latestTs ? Date.now() - latestTs * 1000 : Infinity;
  const intradayFresh = !marketOpen || ageMs < 20 * 60 * 1000;

  return {
    price,
    prevClose: Number.isFinite(prevClose) && prevClose > 0 ? prevClose : null,
    high: Number.isFinite(high) ? high : null,
    low: Number.isFinite(low) ? low : null,
    asOfDate: priceAsOf,
    source: "Yahoo-US",
    intradayFresh,
    isUS: true,
    marketOpen,
  };
}

async function fetchYahooPrice(symbol) {
  if (isGlobalSymbol(symbol)) return fetchGlobalDailyQuote(symbol);
  const yahooSymbol = symbol === "TAIEX"
    ? "^TWII"
    : `${symbol}.TW`;
  const encoded = encodeURIComponent(yahooSymbol);

  const intradayUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encoded}?interval=1m&range=1d&_ts=${Date.now()}`;
  const dailyUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encoded}?interval=1d&range=5d&_ts=${Date.now()}`;

  const [intradayResult, dailyResult] = await Promise.allSettled([
    fetchJson(intradayUrl, 6500),
    fetchJson(dailyUrl, 6500),
  ]);

  let price = null;
  let high = null;
  let low = null;
  let priceAsOf = null;
  let intradayFresh = false;

  if (intradayResult.status === "fulfilled") {
    const r = intradayResult.value?.chart?.result?.[0];
    const timestamps = Array.isArray(r?.timestamp) ? r.timestamp : [];
    const closes = r?.indicators?.quote?.[0]?.close || [];
    const highs = r?.indicators?.quote?.[0]?.high || [];
    const lows = r?.indicators?.quote?.[0]?.low || [];
    const validHighs = highs.map(Number).filter(v=>Number.isFinite(v)&&v>0);
    const validLows = lows.map(Number).filter(v=>Number.isFinite(v)&&v>0);
    if(validHighs.length) high=Math.max(...validHighs);
    if(validLows.length) low=Math.min(...validLows);

    for (let i = Math.min(timestamps.length, closes.length) - 1; i >= 0; i--) {
      const c = Number(closes[i]);
      if (Number.isFinite(c) && c > 0) {
        price = c;
        priceAsOf = new Date(Number(timestamps[i]) * 1000).toISOString();
        const today = taiwanDateStr();
        const barDay = taipeiDateStr(Number(timestamps[i]));
        intradayFresh = barDay === today;
        break;
      }
    }

    // The 13:30 closing auction can be newer than Yahoo's last one-minute
    // bar. Prefer it only when its real trade timestamp is at least as new.
    const metaPrice = Number(r?.meta?.regularMarketPrice);
    const metaTs = Number(r?.meta?.regularMarketTime);
    if (Number.isFinite(metaPrice) && metaPrice > 0 && Number.isFinite(metaTs) && metaTs > 0
        && (!priceAsOf || metaTs * 1000 >= Date.parse(priceAsOf))) {
      price = metaPrice;
      priceAsOf = new Date(metaTs * 1000).toISOString();
      intradayFresh = taipeiDateStr(metaTs) === taiwanDateStr();
    } else if (!Number.isFinite(price) && Number.isFinite(metaPrice) && metaPrice > 0) {
      price = metaPrice;
    }
  }

  let prevClose = null;
  let dailyLatest = null;

  if (dailyResult.status === "fulfilled") {
    const r = dailyResult.value?.chart?.result?.[0];
    const meta = r?.meta || {};
    const timestamps = Array.isArray(r?.timestamp) ? r.timestamp : [];
    const closes = r?.indicators?.quote?.[0]?.close || [];

    const valid = [];
    for (let i = 0; i < Math.min(timestamps.length, closes.length); i++) {
      const c = Number(closes[i]);
      if (Number.isFinite(c) && c > 0) {
        valid.push({ day: taipeiDateStr(Number(timestamps[i])), close: c });
      }
    }

    const today = taiwanDateStr();
    const todayIndex = valid.findIndex((x) => x.day === today);

    if (todayIndex >= 0) {
      dailyLatest = valid[todayIndex].close;
      if (todayIndex > 0) prevClose = valid[todayIndex - 1].close;
    } else if (valid.length) {
      prevClose = valid[valid.length - 1].close;
      dailyLatest = valid[valid.length - 1].close;
    }

    if (!Number.isFinite(prevClose) || prevClose <= 0) {
      prevClose = Number(meta.regularMarketPreviousClose ?? meta.chartPreviousClose);
    }

    if (!Number.isFinite(price) && Number.isFinite(dailyLatest)) {
      price = dailyLatest;
    }
  }

  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("Yahoo no price");
  }

  return {
    price,
    prevClose: Number.isFinite(prevClose) && prevClose > 0 ? prevClose : null,
    high: Number.isFinite(high) ? high : null,
    low: Number.isFinite(low) ? low : null,
    asOfDate: priceAsOf,
    source: "Yahoo",
    intradayFresh,
  };
}

// 今天最後一次看到的真實成交價（邊緣快取，跟著台灣日期換日）。
async function readLastTrade(symbol, day) {
  try {
    const hit = await caches.default.match(new Request(`https://quote-cache.local/last/${day}/${symbol}`));
    if (!hit) return null;
    const j = await hit.json();
    return Number(j?.price) > 0 ? j : null;
  } catch {
    return null;
  }
}
async function writeLastTrade(symbol, day, value) {
  try {
    await caches.default.put(new Request(`https://quote-cache.local/last/${day}/${symbol}`), new Response(JSON.stringify(value), {
      headers: { "content-type": "application/json", "cache-control": "public, max-age=43200" },
    }));
  } catch {
    // Cache is optional.
  }
}
const taipeiDayOf = (iso) => { const t = Date.parse(iso || ""); return Number.isFinite(t) ? new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10) : null; };

// 證交所盤中快照常常沒有「最近成交價」（z 是 "-"）：改用今天最後一次看到的真實成交價；
// 今天還沒看過就用今天的開盤價（也是真實成交）。都沒有才交給後面的 Yahoo／最佳買價。不做任何平均或四捨五入。
export async function fillTwseFromLastTrades(quotes, day, store = { read: readLastTrade, write: writeLastTrade }, marketOpen = isTaiwanTradingHours) {
  for (const [sym, q] of Object.entries(quotes)) {
    if (!q || q.source !== "TWSE") continue;
    // 快照時間是今天才用；快照沒帶時間時，只在台股盤中用（快照就是此刻的）。
    if (taipeiDayOf(q.asOfDate) !== day && !(q.asOfDate == null && marketOpen())) continue;
    if (q.price != null && q.priceSource === "last") { await store.write(sym, day, { price: q.price, asOfDate: q.asOfDate }); continue; }
    if (q.price != null) continue;
    // A prior intraday observation/open is not a verified closing price.
    // Leave it missing after hours so the newer Yahoo feed is actually tried.
    if (!marketOpen()) continue;
    const last = await store.read(sym, day);
    if (last) { q.price = Number(last.price); q.priceSource = "last-seen"; q.isStale = false; q.lastTradeAt = last.asOfDate || null; q.asOfDate = q.asOfDate || new Date().toISOString(); continue; }
    if (Number(q.open) > 0) { q.price = Number(q.open); q.priceSource = "open"; q.isStale = false; q.asOfDate = q.asOfDate || new Date().toISOString(); }
  }
  return quotes;
}

// 證交所整個讀不到（例如連續 502）時：盤中先用「10 分鐘內剛看到的真實成交價」撐著，不要整排退回 Yahoo 延遲價。
// 超過 10 分鐘、不是今天、或不在盤中就不用，照原本順序交給 Yahoo。
export const TWSE_DOWN_LAST_SEEN_MS = 10 * 60 * 1000;
export async function fillWhenTwseDown(quotes, symbols, day, store = { read: readLastTrade }, now = Date.now(), marketOpen = isTaiwanTradingHours) {
  if (!marketOpen()) return quotes;
  for (const sym of symbols) {
    if (quotes[sym]) continue;
    const last = await store.read(sym, day);
    const seenAt = Date.parse(last?.asOfDate || "");
    if (!last || !Number.isFinite(seenAt) || now - seenAt > TWSE_DOWN_LAST_SEEN_MS || taipeiDayOf(last.asOfDate) !== day) continue;
    quotes[sym] = { price: Number(last.price), prevClose: null, high: null, low: null, isStale: false, asOfDate: last.asOfDate, source: "TWSE", priceSource: "last-seen", lastTradeAt: null, twseDown: true };
  }
  return quotes;
}

async function readPrevCloseCache(symbol, day) {
  try {
    const key = new Request(`https://quote-cache.local/prev/${day}/${symbol}`);
    const hit = await caches.default.match(key);
    if (!hit) return null;
    const j = await hit.json();
    return Number.isFinite(j?.prevClose) ? j.prevClose : null;
  } catch {
    return null;
  }
}

async function writePrevCloseCache(symbol, day, prevClose) {
  try {
    const key = new Request(`https://quote-cache.local/prev/${day}/${symbol}`);
    const body = JSON.stringify({ prevClose, day, symbol });
    await caches.default.put(
      key,
      new Response(body, {
        headers: {
          "content-type": "application/json",
          "cache-control": "public, max-age=72000",
        },
      })
    );
  } catch {
    // Cache is optional.
  }
}

// 報價診斷：記下最近幾次「從哪個機房、證交所成功或失敗、哪幾檔不是真實成交價」，給系統健康看。
// 手機可能被分到台灣／香港機房，我們的檢查工具走美國機房，兩邊結果可能不同；有這份紀錄才查得到。
// 只記失敗事件，不記個人資料；同一個執行個體最多每分鐘記一次（省 KV 寫入額度）。
export const QUOTE_DIAG_KEY = "quote-diag";
const quoteDiagLast = { ok: 0, fail: 0 };
export async function recordQuoteDiag(env, entry, now = Date.now()) {
  const kv = env?.health_kv;
  // 只記失敗：每分鐘的排程也會走這裡，每次都是新的執行個體，成功也記的話一天會寫好幾百次 KV（免費額度一天 1000 次）。
  if (!kv || entry.ok) return;
  if (now - quoteDiagLast.fail < 60 * 1000) return;
  quoteDiagLast.fail = now;
  try {
    const prev = JSON.parse((await kv.get(QUOTE_DIAG_KEY)) || "null") || { recent: [] };
    const recent = [{ at: new Date(now).toISOString(), ...entry }, ...(Array.isArray(prev.recent) ? prev.recent : [])].slice(0, 30);
    await kv.put(QUOTE_DIAG_KEY, JSON.stringify({ recent }), { expirationTtl: 7 * 86400 });
  } catch { /* 診斷寫不進去不影響報價 */ }
}

export async function onRequestGet(context) {
  try {
    const url = new URL(context.request.url);
    const forceRefresh = isManualForceRefresh(url);

    const requested = (
      url.searchParams.get("symbols") || "0050,0056,2330"
    )
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    const symbols = [...new Set(requested)].filter(isAllowedSymbol);

    if (!symbols.length) {
      return jsonResponse({ error: "沒有允許的股票代號" }, 400);
    }

    const debug = url.searchParams.get("debug") === "1";
    const day = taiwanDateStr();

    // 台股盤後改為收盤校準快取；美股與隔夜指標沿用即時刷新。
    const liveAfterTwClose = symbols.some((s) => isUsEquitySymbol(s) || isGlobalSymbol(s));
    const autoStopped = shouldAutoStopQuoteRequests() && !liveAfterTwClose;

    const useFugle = fugleEnabledFor(context.request, context.env);
    const cacheVariant = useFugle ? "fugle" : "";
    const cachedQuick = await readQuoteResponseCache(symbols, day, cacheVariant);
    const cachedAt = Date.parse(cachedQuick?.fetchedAt || '');
    const cacheAge = Date.now() - cachedAt;
    const cacheTtl = autoStopped ? POST_CLOSE_CACHE_MS : QUOTE_REFRESH_INTERVAL_MS;
    const closingCacheReady = !autoStopped || cachedAt >= closingCheckpointMs();
    if (cachedQuick && !forceRefresh && cacheAge >= 0 && cacheAge < cacheTtl && closingCacheReady) {
      return jsonResponse({ ...cachedQuick, fromCache: true, ...(autoStopped ? { autoStopped: true } : {}), version: QUOTE_VERSION });
    }

    const quotes = {};
    const errors = [];
    const twseSymbols = symbols.filter((s) => s === "TAIEX" || isTwListedSymbol(s));

    let twseError = null;
    const twseStarted = Date.now();
    if (twseSymbols.length) {
      try {
        Object.assign(quotes, await fetchTwseWithRetry(twseSymbols, debug));
      } catch (e) {
        twseError = String(e?.message || e).slice(0, 160);
        errors.push("TWSE 報價來源暫時失敗");
      }
    }
    const twseMs = Date.now() - twseStarted;

    for (const [sym, q] of Object.entries(quotes)) {
      if (Number.isFinite(q.prevClose)) {
        await writePrevCloseCache(sym, day, q.prevClose);
      }
    }
    await fillTwseFromLastTrades(quotes, day);
    if (twseError) await fillWhenTwseDown(quotes, twseSymbols, day);
    if (useFugle && twseSymbols.length) await fillFromFugle(quotes, twseSymbols, context.env, day);

    for (const sym of symbols) {
      if (quotes[sym] && Number.isFinite(quotes[sym].prevClose)) continue;

      const cached = await readPrevCloseCache(sym, day);
      if (cached != null) {
        if (!quotes[sym]) {
          quotes[sym] = {
            price: null,
            prevClose: cached,
            isStale: true,
            asOfDate: null,
            source: "cache",
            priceSource: null,
          };
        } else {
          quotes[sym].prevClose = cached;
          if (quotes[sym].source === "Yahoo") {
            quotes[sym].source = "cache+Yahoo";
          } else if (!quotes[sym].source) {
            quotes[sym].source = "cache";
          }
        }

        if (debug) {
          quotes[sym].debug = { ...(quotes[sym].debug || {}), usedCachedPrevClose: true };
        }
      }
    }

    const needPrice = symbols.filter((s) => !quotes[s] || quotes[s].price == null || !Number.isFinite(quotes[s].price));

    if (needPrice.length) {
      const results = await Promise.allSettled(needPrice.map((sym) => isUsEquitySymbol(sym) ? fetchYahooUsPrice(sym) : fetchYahooPrice(sym)));

      results.forEach((result, i) => {
        const symbol = needPrice[i];

        if (result.status !== "fulfilled") {
          errors.push(`Yahoo ${symbol}: ${result.reason?.message || result.reason}`);

          if (quotes[symbol] && quotes[symbol].price == null && quotes[symbol].bidFallback) {
            quotes[symbol].price = quotes[symbol].bidFallback.price;
            quotes[symbol].priceSource = quotes[symbol].bidFallback.source;
          } else if (quotes[symbol] && quotes[symbol].price == null && Number.isFinite(quotes[symbol].prevClose)) {
            quotes[symbol].price = quotes[symbol].prevClose;
            quotes[symbol].priceSource = "prev";
            quotes[symbol].isStale = true;
          }
          return;
        }

        const yq = result.value;

        if (quotes[symbol] && Number.isFinite(quotes[symbol].prevClose)) {
          const relevantMarketOpen = yq.isGlobal ? false : yq.isUS ? isUsRegularTradingHours() : isTaiwanTradingHours();
          quotes[symbol] = {
            price: yq.price,
            prevClose: quotes[symbol].prevClose,
            high: yq.high ?? quotes[symbol].high ?? null,
            low: yq.low ?? quotes[symbol].low ?? null,
            isStale: !yq.intradayFresh && relevantMarketOpen,
            asOfDate: yq.asOfDate,
            source: yq.isUS ? "cache+Yahoo-US" : (quotes[symbol].source === "cache" ? "cache+Yahoo" : "TWSE+Yahoo"),
            priceSource: "yahoo",
            isUS: Boolean(yq.isUS),
          };
        } else {
          const yahooPrev = Number.isFinite(yq.prevClose) && yq.prevClose > 0 ? yq.prevClose : yq.price;

          const relevantMarketOpen = yq.isGlobal ? false : yq.isUS ? isUsRegularTradingHours() : isTaiwanTradingHours();
          quotes[symbol] = {
            price: yq.price,
            prevClose: yahooPrev,
            high: yq.high ?? null,
            low: yq.low ?? null,
            isStale: (!yq.intradayFresh && relevantMarketOpen) || !Number.isFinite(yq.prevClose) || yq.prevClose <= 0,
            asOfDate: yq.asOfDate,
            source: yq.isUS ? "Yahoo-US" : "Yahoo",
            priceSource: "yahoo",
            isUS: Boolean(yq.isUS),
            warning: Number.isFinite(yq.prevClose) && yq.prevClose > 0 ? undefined : "no_prevClose_available",
          };
        }
      });
    }

    for (const s of Object.keys(quotes)) {
      delete quotes[s].bidFallback;
      if (quotes[s].price == null || !Number.isFinite(quotes[s].price)) {
        delete quotes[s];
      }
    }

    if (!Object.keys(quotes).length) {
      return jsonResponse({ error: "所有報價來源皆失敗", details: errors, version: QUOTE_VERSION }, 502);
    }

    const sources = [...new Set(Object.values(quotes).map((q) => q.source))];
    const missing = symbols.filter((s) => !quotes[s]);
    const complete = missing.length === 0;

    const payload = {
      ok: true,
      version: QUOTE_VERSION,
      ...(autoStopped ? { autoStopped: true } : {}),
      status: complete ? "complete" : "partial",
      complete,
      requestedCount: symbols.length,
      resolvedCount: symbols.length - missing.length,
      source: sources.join("+"),
      fetchedAt: new Date().toISOString(),
      day,
      quotes,
      missing,
      warnings: errors.map((e) => String(e).startsWith("Yahoo") ? "Yahoo 報價來源暫時失敗" : "TWSE 報價來源暫時失敗"),
    };

    await writeQuoteResponseCache(symbols, day, payload, cacheVariant);
    if (twseSymbols.length) {
      const nonLast = twseSymbols.filter((sym) => quotes[sym]?.priceSource !== "last");
      const work = recordQuoteDiag(context.env, {
        colo: context.request?.cf?.colo || null, ok: !twseError && (!isTaiwanTradingHours() || nonLast.length === 0),
        twseError, twseMs, nonLast: isTaiwanTradingHours() ? nonLast : [], force: forceRefresh,
        sources: [...new Set(Object.values(quotes).map((q) => q.priceSource || q.source))],
      });
      if (context.ctx?.waitUntil) context.ctx.waitUntil(work); else await work;
    }
    return jsonResponse(payload);
  } catch (e) {
    return jsonResponse({ error: "報價服務暫時無法使用", version: QUOTE_VERSION }, 500);
  }
}
