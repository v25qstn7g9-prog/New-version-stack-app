/**
 * functions/ai-connector-prepared.js
 *
 * 資產 App 的獨立 MCP / Agent 工具層。
 *
 * IMPORTANT:
 * - worker.js 的 /mcp 路由已掛載這裡。
 * - 外層 OAuth 先驗證 AI client，再把 server-side portfolio sync token
 *   以 context.syncToken 傳進 handlePreparedAssetMcp()。
 * - 不在原始碼硬編任何 token / secret。
 * - 所有 Assets MCP 工具維持唯讀。
 */
import { onRequestGet as portfolioSyncGet } from "./portfolio-sync.js";
import { onRequestGet as portfolioRiskGet } from "./portfolio-risk.js";
import { factorCollectionStatus } from "./factor-status.js";
import { probeFactorSources } from "./factor-sources.js";
import { claudeAskStatus } from "./ask.js";
import { onRequestGet as quoteGet } from "./quote.js";
import { onRequestGet as newsGet } from "./news.js";
import { onRequestGet as dividendGet } from "./dividend-schedule.js";
import { onRequestGet as dailyHistoryGet } from "./daily-history.js";
import { onRequestGet as holidayGet } from "./holiday-schedule.js";
import { onRequestGet as taifexGet } from "./taifex-tx.js";
import { onRequestGet as healthGet } from "./health-check.js";
import { readIntradayBars } from "./intraday.js";
import { onRequestGet as pendingTradesGet } from "./pending-trades.js";
import { marketClosedStatus } from "./market-calendar.js";
import { INDEX_SYMBOL, isIndexAlias, normalizeQuoteSymbol, readMarketIndex } from "./market-index.js";
import { readMarketSnapshot, readIndexTurnover, readTaiexTurnover, SNAPSHOT_SECTIONS, TURNOVER_INTERVALS } from "./market-snapshot.js";

const SERVER = { name: "z-infinity-assets", version: "1.6.0" };
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const PREPARED_ASSET_TOOLS = [
  {
    name: "portfolio_risk", title: "持股集中度與收盤警示", annotations: READ_ONLY,
    description: "唯讀同步快照的集中度（單檔 >30%、前三大 >60%）、台美股占比與既有收盤排程警示。缺價或匯率時回資料不足，不把台股小計當全組合。非即時、非投資建議。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "asset_summary",
    title: "資產存股摘要",
    annotations: READ_ONLY,
    description:
      "Read the user's latest synchronized portfolio snapshot: holdings, shares, costs, totals and history. This is a synchronized snapshot, not guaranteed real-time market data.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "asset_agent_brief",
    title: "Assets Agent 今日總覽",
    annotations: READ_ONLY,
    description:
      "One compact bounded-agent briefing for broad requests such as '今天資產狀況怎樣' or '幫我看一下資產'. It combines deterministic today-record/market-session status, live portfolio quotes when useful, the TAIEX 加權指數 (field `index`, unless includeLive is false), system-health cards and pending trade confirmations. It never invents asset values and never performs trades.",
    inputSchema: {
      type: "object",
      properties: {
        includeLive: { type: "boolean", description: "Include live portfolio quote snapshot. Default auto: only when useful during/after today's market session. The TAIEX index is included unless this is explicitly false." }
      },
      additionalProperties: false
    },
  },
  {
    name: "today_asset_status",
    title: "今日資產狀態",
    annotations: READ_ONLY,
    description:
      "Answer 'today's assets' deterministically. Check whether today has a saved daily asset record; if not, check Taiwan weekend/TWSE holiday and Taiwan market time. On a holiday, report that the market is closed and cite the latest saved asset record date. Before 09:00 on a trading day, say the market has not opened yet. From 09:00 onward, remind the user to record today's assets when no record exists; after 14:00 mark it overdue. If the TWSE holiday calendar cannot be fetched, status is market_status_unknown (do not guess). Every response includes sync.syncedAt / sync.syncAgeMinutes / sync.stale (older than 72h) and, when no snapshot is found, sync.reason (never_synced / expired / token_mismatch). Never invent today's asset value when there is no saved record.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "portfolio_live_snapshot",
    title: "持股即時概況",
    annotations: READ_ONLY,
    description:
      "Combine the latest synchronized holdings with available quote data and return per-holding latest price, market value and daily change plus portfolio totals. Also returns `index`: the TAIEX 加權指數 / 大盤 (price, prevClose, change, changePct, asOf, tradeDate, source, stale, session); when it cannot be fetched index.available is false with index.reason and null values. Quote coverage can be partial; never invent missing prices.",
    inputSchema: {
      type: "object",
      properties: {
        force: {
          type: "boolean",
          description: "Request a manual quote refresh when true. Use sparingly.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "stock_quote", title: "個股／大盤即時行情", annotations: READ_ONLY,
    description: "Read current/last available quotes for Taiwan stocks, ETFs, TAIEX, SPX, SOX or USDTWD. For the 大盤 / 加權指數 use symbol TAIEX (aliases ^TWII, TWII, t00, 加權指數, 大盤 are accepted); the response then also has a normalized `index` object (change, changePct, tradeDate, stale, session). Missing or stale data must be reported explicitly.",
    inputSchema: { type:"object", properties:{ symbols:{type:"array",items:{type:"string"},minItems:1,maxItems:30}, force:{type:"boolean"} }, required:["symbols"], additionalProperties:false }
  },
  {
    name: "stock_news", title: "持股／個股相關新聞", annotations: READ_ONLY,
    description: "Read recent news for requested stock symbols and optional names.",
    inputSchema: { type:"object", properties:{ symbols:{type:"array",items:{type:"string"},minItems:1,maxItems:30}, names:{type:"array",items:{type:"string"},maxItems:30}, windowHours:{type:"integer",minimum:1,maximum:168}, maxPerSymbol:{type:"integer",minimum:1,maximum:10} }, required:["symbols"], additionalProperties:false }
  },
  {
    name: "daily_history", title: "個股／大盤日K歷史", annotations: READ_ONLY,
    description: "Read daily price history for requested symbols for trend and technical analysis.",
    inputSchema: { type:"object", properties:{ symbols:{type:"array",items:{type:"string"},minItems:1,maxItems:30} }, required:["symbols"], additionalProperties:false }
  },
  {
    name: "dividend_schedule", title: "除權除息預告", annotations: READ_ONLY,
    description: "Read TWSE dividend/ex-right schedule for one or more Taiwan symbols.",
    inputSchema: { type:"object", properties:{ symbols:{type:"array",items:{type:"string"},minItems:1,maxItems:30} }, required:["symbols"], additionalProperties:false }
  },
  {
    name: "holiday_schedule", title: "台股休市行事曆", annotations: READ_ONLY,
    description: "Read the official TWSE holiday/market closure schedule.",
    inputSchema: { type:"object", properties:{}, additionalProperties:false }
  },
  {
    name: "taifex_tx", title: "台指期近月行情", annotations: READ_ONLY,
    description: "Read official TAIFEX nearest-month TX futures quote and session context.",
    inputSchema: { type:"object", properties:{}, additionalProperties:false }
  },
  {
    name: "intraday_bars", title: "盤中 1／5／10／15 分 K（當日暫存）", annotations: READ_ONLY,
    description: "Read today's intraday candles (open/high/low/close) recorded by a background cron every minute during Taiwan market hours (09:00-13:45). Each 1-minute bar is one sampled quote per minute (a minute can occasionally be missing); 5/10/15/30/60-minute bars are aggregated from them and aligned to 09:00. Only about the last 36 hours are kept. If found is false there is no recorded data: say so, never substitute daily bars or live quotes for intraday candles. Bars are sampled, not tick data, so highs/lows may be slightly narrower than the true values and the last bar may be incomplete.",
    inputSchema: { type:"object", properties:{ symbols:{type:"array",items:{type:"string"},maxItems:12}, interval:{type:"integer",enum:[1,5,10,15,30,60],description:"Candle length in minutes. Default 5."}, date:{type:"string",description:"YYYY-MM-DD (Taipei). Default today."}, limit:{type:"integer",minimum:1,maximum:300,description:"Return only the most recent N candles per symbol."} }, additionalProperties:false }
  },
  {
    name: "market_snapshot", title: "大盤盤中快照（市場狀態／指數與成交量／類股／權值股貢獻／台指期／漲跌家數）", annotations: READ_ONLY,
    description: "Read the cached Taiwan market snapshot written by background crons (never fetches upstream at call time). `state`: session (pre_open 08:30-09:00 / open 09:00-13:30 / after_hours_fixed 14:00-14:30 / closed / holiday / unknown when the holiday calendar is not cached), halfDay, settlementDay (TX monthly settlement, 3rd Wednesday). `index`: twse (加權指數 t00) and tpex (櫃買指數 o00) with price/prevClose/change/changePct/open/high/low and `turnover` (cumulative lots and trades, cumValueMillion only after the close, volumeRatio vs the previous 5 trading days at the same minute, projectedLots for the full day, comparisonDays) and `preOpen` (today's 08:30-09:00 trial-match index from MIS, null if none; status partial with reason no_trial_price / mis_not_today means MIS gave no trial value, never treat prevClose as one). `sectors`: TWSE sector indices (MIS t01-t33, name as MIS reports it) with price/prevClose/change/changePct/open/high/low and a per-item asOf/status; status partial with staleCodes when only some items are stale during the session, or with itemErrors when a sector failed to parse and has no earlier value. After the close each item is replaced by the official TWSE MI_INDEX close only when its code maps to a report row (by the name MIS gave for that code, or the name saved for the same code on the previous trading day); codes that do not map keep the last MIS tick (finalized false) and are named in finalReason, and report rows that map to no code are listed with code null. officialFields lists what the report gave, computed lists fields recomputed from it (change from close − prevClose when the report lacks it; prevClose from close − change), intraday.fields lists prevClose/open/high/low taken from the last MIS tick; an item is finalized/closed only when the report has its close, change and changePct, prevClose/open/high/low are present, and that MIS tick is from 13:30 or later — otherwise status partial with missing and note. The block is finalized only when every item is, otherwise status partial with finalReason. `weights`: ESTIMATED index-point contributions of the 10 largest listed stocks by previous-day market cap (method = estimate; points ≈ index prevClose × weight × stock change%; weight = shares outstanding × close ÷ total listed common-stock market cap), plus topPoints, othersPoints, tsmcPoints and indexChangeExTsmc (index change minus TSMC's contribution); a stock whose last fetch failed keeps its last values with `error` — per-item status stale during the session, closed outside it (codes in errorCodes), partial if it has no price at all. Always call these estimates, never official TWSE figures. `futures`: TAIEX futures near month (TX) price, change vs previous settlement, contractMonth, settlementDate/settlementDay, and basis = futures − TAIEX from the same Taipei minute (basisPct); basis is null with basisReason when the index is missing or from a different minute. Between 08:45 and 09:00 futures are written by the pre-open job about every 5 minutes into the same cache the session uses (asOf shows the tick time; stale only after that interval). closeTime is the day-session close: 13:45, or 13:30 on the expiring contract's last trading day. After closeTime the TAIFEX daily report close replaces it (fields the report lacks are listed in missing and the block stays partial, not finalized: change is recomputed from close − prevSettle (computed), high/low come from the last MIS tick (intraday.fields)), and the closing basis uses the 13:30 TAIEX close only. `breadth`: advancers/decliners for listed common stocks (4-digit codes), twse and tpex separately: up, down, flat, noTrade, limitUp, limitDown (limit moves are included in up/down), covered (stocks counted) vs expected (stocks in the day's code list). During the session it is counted from MIS quotes in batches of 100, one full round every 5 minutes; asOf and windowStart/windowEnd are MIS source times (latest / earliest / latest of the round's batches), fetchedAt is when the batches were fetched. Failed, incomplete or not-updated batches reuse their previous counts (status partial, failedBatches lists them); a round with nothing new is stale; never collected is unavailable with a reason (e.g. intraday_source_blocked, codes_not_prepared). After the close the official TWSE MI_INDEX / TPEx counts replace it (finalized true, status closed); until then status partial with finalReason, including when the last intraday round ended more than 12 minutes before 13:30 (that case is stale only while the session is open). twse and tpex are independent: one market with no counts today falls back to its own last cached day (`day` shows which day) while the other stays on today. Every block has source/asOf/fetchedAt/status and `day` (the trading day the values belong to): ok, stale (only during the block's own session: not updated or the last fetch failed; previous values are kept and `error` explains), partial (comparison base not settled — fewer than 5 days, missing days, or days skipped while the calendar was unknown, see comparisonReason — or TPEx which has no public 5-second statistics, or the close report / index fields are incomplete, or only some items fresh/finalized), suspect (source value rejected), closed (outside the session; not stale). Outside the session a closed index block can still carry `error`: no_data_today means today is a trading day but only the previous day's data (see `day`) exists, so never present it as today's close. On index blocks closeFillError / lastFetchError are further reasons for the same block; errorAt / closeFillErrorAt / lastFetchErrorAt are when each failed fetch happened, and comparisonErrorAt is when a fetch behind comparisonReason failed (incl. a day served by the OpenAPI fallback). sectors / weights / futures and breadth.twse / breadth.tpex instead carry `errors`: [{source, error, at}] with source mis (intraday MIS), closeFill (after-close official report) or kv (cache read), one entry per source = its latest failure that day, for today and for the data's own day when `day` is earlier; a later success does not remove an entry — status says whether the values are current. Their reason no_data_today means the same as the index error above. Data is for personal use only and must not be redistributed.",
    inputSchema: { type:"object", properties:{ sections:{ type:"array", items:{ type:"string", enum: SNAPSHOT_SECTIONS }, uniqueItems:true, description:"Sections to return. Default all: state, index, sectors, weights, futures, breadth." } }, additionalProperties:false }
  },
  {
    name: "index_turnover", title: "大盤每分鐘累計成交量與前 5 日同時間對照", annotations: READ_ONLY,
    description: "Read the cached per-minute cumulative volume series (lots = 張, trades = 筆) for TWSE (default) or TPEx, each row [time, cumLots, cumTrades, prev5AvgLots, volumeRatio] where prev5AvgLots is the previous 5 trading days' average at the same minute (TWSE MI_5MINS). Also returns previous days' full-day totals, today's volumeRatio / projectedLots, and the official close totals incl. trade value (million TWD) once published after the close. TPEx has no same-time comparison (status partial); an unsettled TWSE comparison base is also partial with comparisonReason. Outside the session status is closed; `error`, closeFillError and lastFetchError still say what is incomplete, each with its fetch time (errorAt / closeFillErrorAt / lastFetchErrorAt). If found is false there is no recorded data: say so and give `error` / closeFillError when present (e.g. the close report fetch failed), never estimate. Personal use only; do not redistribute.",
    inputSchema: { type:"object", properties:{ date:{ type:"string", description:"YYYY-MM-DD (Taipei). Default today." }, market:{ type:"string", enum:["twse","tpex"], description:"Default twse." }, interval:{ type:"integer", enum: TURNOVER_INTERVALS, description:"1 or 5 minutes. Default 1." } }, additionalProperties:false }
  },
  {
    name: "system_health", title: "資產 App 系統健康", annotations: READ_ONLY,
    description: "Read existing system health cards without triggering a new AI health check.",
    inputSchema: { type:"object", properties:{}, additionalProperties:false }
  },
  {
    name: "factor_collection_status", title: "預測因子收集狀態", annotations: READ_ONLY,
    description: "Check whether the Trend Radar prediction factors are still being collected: for the last few days of synced factor records, how many records were saved (morning 09:25 / closeLock 13:25, and the 13:25 tomorrow forecast) and how many had each factor filled (index/stock %, news, institutional, KD 5/15/60/daily/monthly, RVOL, VWAP, previous-day breadth, margin, S&P500, SOX, USD/TWD, TX futures). Read-only; data comes from the app's last sync.",
    inputSchema: { type:"object", properties:{ days:{ type:"integer", minimum:1, maximum:30, description:"How many recent days to summarize. Default 8." } }, additionalProperties:false }
  },
  {
    name: "pending_trades", title: "待確認股票交易", annotations: READ_ONLY,
    description: "Read stock trades currently queued for confirmation in the Assets app. This does not modify holdings.",
    inputSchema: { type:"object", properties:{}, additionalProperties:false }
  }
];

function rpc(id, result) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function rpcError(id, code, message, status = 200) {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }),
    {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}

function toolResult(data, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
    isError,
  };
}

function validSyncToken(token) {
  return /^[A-Za-z0-9_-]{16,128}$/.test(String(token || ""));
}

async function readPortfolio(env, syncToken) {
  const req = new Request("https://asset-app.local/api/portfolio-sync", {
    headers: { authorization: `Bearer ${syncToken}` },
  });
  const res = await portfolioSyncGet({ request: req, env });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.detail || data?.error || `portfolio HTTP ${res.status}`);
  return data;
}

async function readQuotes(env, symbols, force = false) {
  if (!symbols.length) return { ok: true, quotes: {}, missing: [] };
  const url = new URL("https://asset-app.local/quote");
  url.searchParams.set("symbols", symbols.join(","));
  if (force) url.searchParams.set("force", "1");
  const res = await quoteGet({ request: new Request(url), env });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `quote HTTP ${res.status}`);
  return data || { ok: false, quotes: {}, missing: symbols };
}

function indexDeps(env) {
  return {
    readQuotes: (symbols, force) => readQuotes(env, symbols, force),
    readHoliday: (date) => marketClosedToday(date),
  };
}

// 既有欄位不動，只多帶排程快取裡的上市成交量摘要（讀 KV，不打外部來源）。
async function readIndex(env, options) {
  const index = await readMarketIndex(indexDeps(env), options);
  const { turnover, reason, status, error } = await readTaiexTurnover(env);
  // KV 讀取失敗時多帶 unavailable 與錯誤，和「快取裡沒有」分開。
  return { ...index, turnover, ...(turnover ? {} : { turnoverReason: reason, ...(status ? { turnoverStatus: status, turnoverError: error } : {}) }) };
}

const FX_SYMBOL = "USDTWD";

// 持股代號不是數字開頭就當美股（跟 bg-core.js buildRecord 的 isUS 判斷一致）。
function isUsHoldingSymbol(symbol) {
  const s = String(symbol || "").trim();
  return Boolean(s) && !/^[0-9]/.test(s);
}

function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}

function taipeiNowParts(now = new Date()) {
  const t = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  return {
    date: t.toISOString().slice(0, 10),
    hour: t.getUTCHours(),
    minute: t.getUTCMinutes(),
    weekday: t.getUTCDay(),
    minuteOfDay: t.getUTCHours() * 60 + t.getUTCMinutes(),
  };
}

function compactDailyRecord(record) {
  if (!record || typeof record !== "object") return null;
  const num = (v) => Number.isFinite(Number(v)) ? Number(v) : null;
  const totalAsset = num(record.totalAsset) ?? (
    num(record.twValue) != null || num(record.usValue) != null
      ? (num(record.twValue) || 0) + (num(record.usValue) || 0)
      : null
  );
  return {
    date: String(record.date || ""),
    totalAsset,
    twValue: num(record.twValue),
    usValue: num(record.usValue),
    totalCost: num(record.totalCost) ?? (
      num(record.twCost) != null || num(record.usCost) != null
        ? (num(record.twCost) || 0) + (num(record.usCost) || 0)
        : null
    ),
  };
}

// 資產快照多久沒更新算「太舊」：跟 Atlas Muse 一致（72 小時）。
const SYNC_STALE_MINUTES = 72 * 60;

// 回傳同步快照的時間資訊，所有 today_asset_status / asset_agent_brief 的回應都會帶。
export function describeSync(portfolio, now = new Date()) {
  const found = Boolean(portfolio?.found && portfolio?.summary);
  const syncedAt = found ? (portfolio.summary.syncedAt || null) : (portfolio?.lastSyncedAt || null);
  const t = Date.parse(String(syncedAt || ""));
  const syncAgeMinutes = Number.isFinite(t) ? Math.max(0, Math.round((now.getTime() - t) / 60000)) : null;
  return {
    found,
    syncedAt,
    syncAgeMinutes,
    stale: syncAgeMinutes == null ? null : syncAgeMinutes > SYNC_STALE_MINUTES,
    reason: found ? null : (portfolio?.reason || null),
  };
}

function syncAgeText(sync) {
  if (sync?.syncAgeMinutes == null) return "";
  const m = sync.syncAgeMinutes;
  if (m < 60) return `${m} 分鐘前`;
  if (m < 48 * 60) return `約 ${Math.round(m / 60)} 小時前`;
  return `約 ${Math.round(m / 1440)} 天前`;
}

function unavailableAdvice(reason) {
  if (reason === "expired") return "快照已超過保存期限（14 天沒有上傳）：打開存股 App 讓它重新上傳一次（App 開著時會自動同步）。";
  if (reason === "token_mismatch") return "這組 token 沒有上傳紀錄，但最近有其他 token 在上傳：連接器登入時的 token 可能和 App「計畫 → Z∞ 同步」目前的 token 不同，請重新連接並貼上 App 目前的 token。";
  if (reason === "never_synced") return "這組 token 從未上傳過：打開存股 App →「計畫 → Z∞ 同步」確認已開啟，App 開著時會自動同步上傳。";
  return "開啟存股 App 等待自動同步；若開啟 App 後仍無快照，檢查 App 的 Z∞ 同步狀態與連接器登入時的 token 是否一致；不要推定沒有持股。";
}

// TWSE 休市判斷：回傳 { closed: true|false|null, reason }；抓不到行事曆 → null（未知）。
async function marketClosedToday(date) {
  try {
    return await marketClosedStatus(date);
  } catch {
    return { closed: null, reason: null };
  }
}

// 每個狀態都帶上 sync（syncedAt / syncAgeMinutes / stale / reason）；快照太舊時在 message 後面加註。
async function todayAssetStatus(env, syncToken) {
  const meta = {};
  const result = await todayAssetStatusCore(env, syncToken, meta);
  const note = meta.staleNote && result.message && !result.message.includes(meta.staleNote) ? meta.staleNote : "";
  return { ...result, sync: meta.sync || null, message: result.message ? result.message + note : result.message };
}

async function todayAssetStatusCore(env, syncToken, meta = {}) {
  const p = await readPortfolio(env, syncToken);
  const summary = p?.summary || null;
  const sync = describeSync(p);
  meta.sync = sync;
  if (!p?.found || !summary) {
    const last = sync.syncedAt ? `最後一次上傳是 ${sync.syncedAt}（${syncAgeText(sync)}）。` : "";
    return {
      ok: true,
      status: "snapshot_unavailable",
      today: taipeiNowParts().date,
      marketDay: null,
      hasTodayRecord: null,
      latestRecord: null,
      sync,
      message: `連接器尚未讀到這組 token 的同步快照，無法判斷今日或歷史資產紀錄。${last}${sync.reason === "token_mismatch" ? "" : "存股 App 開啟時會自動同步。"}`,
      recommendation: unavailableAdvice(sync.reason),
    };
  }
  const staleNote = sync.stale ? `（注意：這份快照是 ${syncAgeText(sync)} 上傳的，可能不是最新持股）` : "";
  meta.staleNote = staleNote;
  const rows = Array.isArray(summary?.dataset?.dailyRecords) ? summary.dataset.dailyRecords : [];
  const records = rows
    .filter(r => /^\d{4}-\d{2}-\d{2}$/.test(String(r?.date || "")))
    .sort((a,b) => String(b.date).localeCompare(String(a.date)));
  const now = taipeiNowParts();
  const todayRecordRaw = records.find(r => String(r.date) === now.date) || null;
  const latestRaw = records[0] || null;
  const todayRecord = compactDailyRecord(todayRecordRaw);
  const latestRecord = compactDailyRecord(latestRaw);

  if (todayRecord) {
    return {
      ok: true,
      status: "recorded",
      today: now.date,
      marketDay: true,
      hasTodayRecord: true,
      record: todayRecord,
      message: "今天已有資產紀錄，請直接以這筆實際紀錄回答。",
      recommendation: "若要看盤中變化，可另外查即時行情；不要用即時行情覆蓋已保存的每日資產紀錄。",
    };
  }

  let holiday = false;
  let holidayName = null;
  const weekend = now.weekday === 0 || now.weekday === 6;
  if (weekend) {
    holiday = true;
    holidayName = now.weekday === 6 ? "週六休市" : "週日休市";
  } else {
    const market = await marketClosedToday(now.date);
    if (market.closed === null) {
      // 抓不到 TWSE 行事曆時不能假設「有開盤」，也不能假設休市。
      return {
        ok: true,
        status: "market_status_unknown",
        today: now.date,
        marketDay: null,
        hasTodayRecord: false,
        latestRecord,
        sync,
        message: (latestRecord
          ? `暫時無法取得 TWSE 休市行事曆，不能確定今天是否開盤；目前最新實際資產紀錄是 ${latestRecord.date}。`
          : "暫時無法取得 TWSE 休市行事曆，不能確定今天是否開盤，而且目前沒有歷史資產紀錄。"),
        recommendation: "先不要據此提醒補登或宣稱休市；稍後再查一次。",
      };
    }
    if (market.closed) {
      holiday = true;
      holidayName = market.reason || "TWSE 休市日";
    }
  }

  if (holiday) {
    return {
      ok: true,
      status: "market_closed",
      today: now.date,
      marketDay: false,
      hasTodayRecord: false,
      holiday: holidayName,
      latestRecord,
      message: latestRecord
        ? `今天是例假／休市日（${holidayName}），今天沒有資產紀錄；目前最新實際資產紀錄是 ${latestRecord.date}。`
        : `今天是例假／休市日（${holidayName}），目前也沒有可用的歷史資產紀錄。`,
      recommendation: "休市日不需要為了補日期而新增一筆相同資產；沿用最近一次實際記錄作為參考即可。",
    };
  }

  if (now.minuteOfDay < 9 * 60) {
    return {
      ok: true,
      status: "pre_market",
      today: now.date,
      marketDay: true,
      hasTodayRecord: false,
      latestRecord,
      message: latestRecord
        ? `今天是開盤日，但現在還沒到 09:00；尚未開盤。最新資產紀錄是 ${latestRecord.date}。`
        : "今天是開盤日，但現在還沒到 09:00；尚未開盤，而且目前沒有歷史資產紀錄。",
      recommendation: "先不用記今日資產；等收盤後再記，避免把盤前數字當成今日收盤資產。",
    };
  }

  if (now.minuteOfDay < 14 * 60) {
    const beforeClose = now.minuteOfDay < 13 * 60 + 30;
    return {
      ok: true,
      status: beforeClose ? "trading_no_record" : "post_close_reminder",
      today: now.date,
      marketDay: true,
      hasTodayRecord: false,
      latestRecord,
      message: beforeClose
        ? "今天是開盤日，目前尚未看到今日資產紀錄。"
        : "今天已收盤，目前尚未看到今日資產紀錄，記得補登今天的資產。",
      recommendation: beforeClose
        ? "盤中可以先看即時行情，但每日資產建議收盤後再記；若你只是問『今天資產』，不要拿即時估值冒充每日紀錄。"
        : "現在是最適合記錄的時間；完成後再用今日紀錄做損益與趨勢比較。",
    };
  }

  return {
    ok: true,
    status: "record_overdue",
    today: now.date,
    marketDay: true,
    hasTodayRecord: false,
    latestRecord,
    message: "今天是開盤日，已過 14:00 仍沒有看到今日資產紀錄，提醒你補登。",
    recommendation: "優先補今天的實際資產紀錄；在補登前，任何『今日資產』回答都應明確標示為缺紀錄，不用即時估值代填。",
  };
}

async function liveSnapshot(env, syncToken, force) {
  const portfolio = await readPortfolio(env, syncToken);
  if (!portfolio?.found || !portfolio.summary) {
    // 大盤跟持股快照無關，沒有快照也照樣回報。
    const index = await readIndex(env, { force: Boolean(force) });
    return { ok: true, found: false, syncedAt: null, holdings: [], index };
  }

  const summary = portfolio.summary;
  const rawHoldings = Array.isArray(summary.holdings) ? summary.holdings : [];
  const symbols = [...new Set(rawHoldings.map((h) => String(h?.symbol || "").trim().toUpperCase()).filter(Boolean))];
  // 美股報價是美元，要乘 USD→TWD 才能跟台股加總（同 bg-core.js buildRecord）。
  const hasUS = symbols.some(isUsHoldingSymbol);
  // 跟前端一樣把 TAIEX 跟持股放在同一次 /quote（同一組 symbols → 共用 quote.js 的回應快取）。
  // 只有持有美股時才多要 USDTWD；純台股的 symbols 維持原樣，quote 快取鍵不變。
  const requestSymbols = symbols.length
    ? [...new Set([...symbols, INDEX_SYMBOL, ...(hasUS ? [FX_SYMBOL] : [])])]
    : [];
  const quoteData = await readQuotes(env, requestSymbols, Boolean(force));
  const quotes = quoteData?.quotes && typeof quoteData.quotes === "object" ? quoteData.quotes : {};
  const index = await readIndex(env, { force: Boolean(force), quoteData });
  const fxQuote = hasUS ? (quotes[FX_SYMBOL] || null) : null;
  const fxPrice = n(fxQuote?.price);
  const fxRate = fxPrice != null && fxPrice > 0 ? fxPrice : null;
  // 匯率缺失或無效（null／0／負數）時：美股的 marketValue／dailyChange 設為 null，不默默把美元當台幣，
  // 也不計入 covered 合計；把 "USDTWD" 列進 missingQuotes，quoteStatus 不可宣稱 complete，note 會說明缺匯率。
  const fxMissing = hasUS && fxRate == null;
  // 大盤抓不到不影響「持股報價是否完整」（前端也是這樣算）。
  const holdingSet = new Set(symbols);
  const missingQuotes = Array.isArray(quoteData?.missing) ? quoteData.missing.filter((s) => holdingSet.has(s)) : [];
  if (fxMissing && !missingQuotes.includes(FX_SYMBOL)) missingQuotes.push(FX_SYMBOL);
  let quoteStatus = quoteData?.status === "partial" && missingQuotes.length === 0 ? "complete" : (quoteData?.status || null);
  if (fxMissing && quoteStatus === "complete") quoteStatus = "partial";

  let coveredMarketValue = 0;
  let coveredDailyChange = 0;
  let coveredPrevValue = 0;
  let coveredCount = 0;

  const holdings = rawHoldings.map((h) => {
    const symbol = String(h?.symbol || "").trim().toUpperCase();
    const shares = n(h?.shares);
    const q = quotes[symbol] || null;
    const price = n(q?.price);
    const prevClose = n(q?.prevClose);
    const isUS = isUsHoldingSymbol(symbol);
    // 台股維持原公式（不乘任何係數，數值與修改前完全相同）；美股乘匯率換成台幣，缺匯率則一律 null。
    // 刻意不套用 usBrokerCalibration：這裡是「報價 × 股數」的即時估值，跟原本一樣不做券商校正。
    const toTwd = (usd) => (isUS ? (fxRate != null ? usd * fxRate : null) : usd);
    const marketValue = shares != null && price != null ? toTwd(shares * price) : null;
    const dailyChange = shares != null && price != null && prevClose != null ? toTwd(shares * (price - prevClose)) : null;
    // 百分比與幣別無關，不受匯率影響。
    const dailyChangePct = price != null && prevClose != null && prevClose > 0 ? ((price - prevClose) / prevClose) * 100 : null;

    if (marketValue != null) {
      coveredMarketValue += marketValue;
      coveredCount += 1;
    }
    if (dailyChange != null) coveredDailyChange += dailyChange;
    // 前收市值也用台幣，避免 coveredDailyChangePct 混用美元與台幣；缺匯率的美股不計入。
    const prevValue = shares != null && prevClose != null ? toTwd(shares * prevClose) : null;
    if (prevValue != null) coveredPrevValue += prevValue;

    const row = {
      symbol,
      name: String(h?.name || ""),
      shares,
      avgCost: n(h?.avgCost),
      latestPrice: price,
      prevClose,
      marketValue,
      dailyChange,
      dailyChangePct,
      quoteSource: q?.source || null,
      quoteAsOf: q?.asOfDate || null,
      stale: q?.isStale ?? q?.stale ?? null,
    };
    // 稽核欄位只加在美股那一筆（latestPrice／prevClose 是美元原價，marketValue／dailyChange 是台幣或 null）；
    // 台股物件的 key 與值跟修改前完全相同，不加任何新欄位。
    if (isUS) {
      row.isUS = true;
      row.currency = "USD";
      row.fxRate = fxRate;
    }
    return row;
  });

  const baseNote =
    coveredCount === holdings.length
      ? "全部持股皆有可用報價。"
      : "報價涵蓋不完整；總市值與當日損益只計入有可用報價的持股，不補猜缺失數字。";

  const result = {
    ok: true,
    found: true,
    syncedAt: summary.syncedAt || null,
    quoteFetchedAt: quoteData?.fetchedAt || null,
    quoteStatus,
    coverage: { quotedHoldings: coveredCount, totalHoldings: holdings.length },
    totals: {
      syncedTotalAssets: n(summary.totalAssets),
      coveredMarketValue: coveredCount ? coveredMarketValue : null,
      coveredDailyChange: coveredCount ? coveredDailyChange : null,
      coveredDailyChangePct:
        coveredPrevValue > 0 ? (coveredDailyChange / coveredPrevValue) * 100 : null,
    },
    holdings,
    missingQuotes,
    index,
    note: fxMissing
      ? `${baseNote}缺少 USDTWD 匯率，美股市值與當日損益無法換算成台幣，已設為 null 且不計入合計。`
      : baseNote,
  };
  // 頂層 fx 只在持股含美股時才出現；純台股回應的 key 集合維持修改前的樣子。
  if (hasUS) {
    result.fx = { symbol: FX_SYMBOL, rate: fxRate, source: fxQuote?.source || null, asOf: fxQuote?.asOfDate || null, missing: fxMissing };
  }
  return result;
}

async function readHealthCards(env) {
  try {
    const res = await healthGet({ request: new Request("https://asset-app.local/api/health-cards"), env });
    const data = await res.json().catch(() => null);
    return Array.isArray(data?.cards) ? data.cards : [];
  } catch {
    return [];
  }
}

async function readPendingTrades(env, syncToken) {
  try {
    const req = new Request("https://asset-app.local/api/pending-trades", {
      headers: { authorization: `Bearer ${syncToken}` },
    });
    const res = await pendingTradesGet({ request: req, env });
    const data = await res.json().catch(() => null);
    return Array.isArray(data?.pending) ? data.pending : [];
  } catch {
    return [];
  }
}

async function assetAgentBrief(env, syncToken, args = {}) {
  const today = await todayAssetStatus(env, syncToken);
  const now = taipeiNowParts();
  const autoLive = today?.marketDay === true && now.minuteOfDay >= 9 * 60 && now.minuteOfDay <= 14 * 60;
  const wantLive = args?.includeLive === true || (args?.includeLive !== false && autoLive);

  const [healthCards, pending, live] = await Promise.all([
    readHealthCards(env),
    readPendingTrades(env, syncToken),
    wantLive ? liveSnapshot(env, syncToken, false).catch(() => null) : Promise.resolve(null),
  ]);
  // 大盤：有即時快照就沿用（同一次 /quote），否則單獨查；includeLive:false 時不查任何即時行情。
  let index = null;
  if (live?.index) index = live.index;
  else if (args?.includeLive !== false) index = await readIndex(env, {});

  const pendingHealth = healthCards.filter(c => c?.status === "pending");
  const attention = [];
  const nextActions = [];

  if (today?.status === "snapshot_unavailable") {
    attention.push("連接器尚無可讀取的同步快照");
    nextActions.push(unavailableAdvice(today?.sync?.reason));
  } else if (today?.status === "market_status_unknown") {
    attention.push("暫時無法取得 TWSE 休市行事曆");
    nextActions.push("稍後再確認今天是否開盤，再決定要不要補登資產");
  } else if (today?.status === "post_close_reminder" || today?.status === "record_overdue") {
    attention.push("今天尚未完成資產紀錄");
    nextActions.push("補登今天的實際資產紀錄");
  } else if (today?.status === "trading_no_record") {
    nextActions.push("盤中先看行情；收盤後再記今日資產");
  } else if (today?.status === "pre_market") {
    nextActions.push("09:00 前不用記今日資產，等收盤後再記");
  } else if (today?.status === "market_closed") {
    nextActions.push("休市日不用重複補一筆相同資產");
  } else if (today?.status === "recorded") {
    nextActions.push("今天已有實際資產紀錄，不用重複登記");
  }

  if (today?.sync?.found && today.sync.stale) {
    attention.push(`資產同步快照最後更新在${syncAgeText(today.sync)}，可能不是最新持股`);
    nextActions.push("打開存股 App 讓它上傳一次（App 開著時會自動同步）");
  }
  if (pending.length) {
    attention.push(`有 ${pending.length} 筆待確認交易`);
    nextActions.push("有空時檢查待確認交易；未確認前不視為已寫入持股");
  }
  if (pendingHealth.length) {
    attention.push(`系統有 ${pendingHealth.length} 張待處理健康卡`);
    nextActions.push("查看系統健康卡，必要時再處理");
  }
  if (live?.coverage && live.coverage.quotedHoldings < live.coverage.totalHoldings) {
    attention.push("即時報價涵蓋不完整");
  }

  return {
    ok: true,
    service: "z-infinity-assets-agent",
    mode: "bounded-read-only-agent",
    today: {
      status: today?.status || null,
      date: today?.today || now.date,
      marketDay: today?.marketDay ?? null,
      hasTodayRecord: today?.hasTodayRecord ?? null,
      holiday: today?.holiday || null,
      message: today?.message || null,
      record: today?.record || null,
      latestRecord: today?.latestRecord || null,
      recommendation: today?.recommendation || null,
    },
    sync: today?.sync || null,
    live: live ? {
      quoteFetchedAt: live.quoteFetchedAt || null,
      quoteStatus: live.quoteStatus || null,
      coverage: live.coverage || null,
      totals: live.totals || null,
      missingQuotes: live.missingQuotes || [],
    } : null,
    index,
    pendingTrades: {
      count: pending.length,
      items: pending.slice(0, 5).map(x => ({
        id: x?.id || null,
        date: x?.date || null,
        symbol: x?.symbol || null,
        action: x?.action || null,
        shares: x?.shares ?? null,
        price: x?.price ?? null,
      })),
    },
    systemHealth: {
      pendingCount: pendingHealth.length,
      cards: pendingHealth.slice(-5).map(c => ({
        id: c?.id || null,
        severity: c?.severity || null,
        summary: c?.summary || null,
        detectedAt: c?.detectedAt || null,
      })),
    },
    attention,
    nextActions,
    guardrails: [
      "沒有今日實際資產紀錄時，不用即時估值冒充每日資產。",
      "即時報價只作盤中/最近行情參考，不改寫每日紀錄。",
      "此 Agent 唯讀，不會自行新增交易或修改持股。",
    ],
  };
}

async function endpointTool(handler, path, env, params = {}) {
  const url = new URL("https://asset-app.local" + path);
  for (const [key, value] of Object.entries(params)) {
    if (value == null || value === "" || (Array.isArray(value) && !value.length)) continue;
    url.searchParams.set(key, Array.isArray(value) ? value.join(",") : String(value));
  }
  const res = await handler({ request: new Request(url), env });
  const data = await res.json().catch(() => null);
  return toolResult(data ?? { ok:false, error:"Invalid endpoint response" }, !res.ok || data?.ok === false);
}

// stock_quote：大盤別名正規化成 TAIEX；沒有代號時直接回錯，
// 不能讓 /quote 的預設代號（0050,0056,2330）冒充使用者要查的東西。
export function stockQuoteSymbols(args = {}) {
  const raw = [];
  const push = (v) => {
    if (Array.isArray(v)) v.forEach(push);
    else if (typeof v === "string") v.split(",").forEach((x) => raw.push(x));
  };
  push(args?.symbols);
  push(args?.symbol); // 有些 client 會送單數 symbol；舊版會被忽略而回傳預設代號。
  const aliases = {};
  const symbols = [];
  for (const r of raw) {
    const original = String(r).trim();
    if (!original) continue;
    const s = normalizeQuoteSymbol(original);
    if (s === INDEX_SYMBOL && original.toUpperCase() !== INDEX_SYMBOL && isIndexAlias(original)) aliases[original] = INDEX_SYMBOL;
    if (!symbols.includes(s)) symbols.push(s);
  }
  return { symbols: symbols.slice(0, 30), aliases };
}

async function stockQuote(env, args) {
  const { symbols, aliases } = stockQuoteSymbols(args);
  if (!symbols.length) {
    return toolResult({ ok: false, error: "請提供 symbols（例如 [\"2330\"]；大盤用 \"TAIEX\"）" }, true);
  }
  const url = new URL("https://asset-app.local/quote");
  url.searchParams.set("symbols", symbols.join(","));
  if (args?.force) url.searchParams.set("force", "1");
  const res = await quoteGet({ request: new Request(url), env });
  const data = (await res.json().catch(() => null)) ?? { ok: false, error: "Invalid endpoint response" };
  const extra = {};
  if (Object.keys(aliases).length) extra.aliases = aliases;
  const failed = !res.ok || data?.ok === false;
  const onlyIndex = symbols.length === 1 && symbols[0] === INDEX_SYMBOL;
  if (symbols.includes(INDEX_SYMBOL)) {
    extra.index = await readIndex(env, {
      force: Boolean(args?.force),
      quoteData: res.ok ? data : null,
      // 只查大盤而 /quote 已經整個失敗（所有來源都掛）→ 不再重打一次上游。
      refetch: !(onlyIndex && !res.ok),
      priorError: res.ok ? null : (data?.error || `quote HTTP ${res.status}`),
    });
  }
  // 只查大盤、/quote 因收盤後自動停止而沒資料，但大盤另外取得成功 → 不算錯誤。
  return toolResult({ ...data, ...extra }, failed && !(onlyIndex && extra.index?.available));
}

async function callTool(name, args, env, syncToken) {
  if (name === "portfolio_risk") {
    const res = await portfolioRiskGet({ request: new Request("https://asset-app.local/api/portfolio-risk", { headers: { authorization: `Bearer ${syncToken}` } }), env });
    const data = await res.json();
    return toolResult(data, !res.ok || data?.ok === false);
  }
  if (name === "asset_summary") {
    const data = await readPortfolio(env, syncToken);
    return toolResult(data, data?.ok === false);
  }
  if (name === "asset_agent_brief") {
    try {
      return toolResult(await assetAgentBrief(env, syncToken, args || {}));
    } catch (error) {
      return toolResult({ ok: false, error: String(error?.message || error).slice(0, 300) }, true);
    }
  }
  if (name === "today_asset_status") {
    try {
      return toolResult(await todayAssetStatus(env, syncToken));
    } catch (error) {
      return toolResult({ ok: false, error: String(error?.message || error).slice(0, 300) }, true);
    }
  }
  if (name === "portfolio_live_snapshot") {
    try {
      return toolResult(await liveSnapshot(env, syncToken, args?.force));
    } catch (error) {
      return toolResult({ ok: false, error: String(error?.message || error).slice(0, 300) }, true);
    }
  }
  if (name === "stock_quote") return stockQuote(env, args || {});
  if (name === "stock_news") return endpointTool(newsGet, "/news", env, { symbols: args?.symbols, names: args?.names, windowHours: args?.windowHours, maxPerSymbol: args?.maxPerSymbol });
  if (name === "daily_history") return endpointTool(dailyHistoryGet, "/daily-history", env, { symbols: args?.symbols });
  if (name === "intraday_bars") {
    try {
      const data = await readIntradayBars(env, args || {});
      return toolResult(data, data?.ok === false);
    } catch (error) {
      return toolResult({ ok: false, error: String(error?.message || error).slice(0, 300) }, true);
    }
  }
  if (name === "market_snapshot" || name === "index_turnover") {
    try {
      const data = name === "market_snapshot" ? await readMarketSnapshot(env, args || {}) : await readIndexTurnover(env, args || {});
      return toolResult(data, data?.ok === false);
    } catch (error) {
      return toolResult({ ok: false, error: String(error?.message || error).slice(0, 300) }, true);
    }
  }
  if (name === "dividend_schedule") return endpointTool(dividendGet, "/dividend-schedule", env, { symbols: args?.symbols });
  if (name === "holiday_schedule") return endpointTool(holidayGet, "/holiday-schedule", env);
  if (name === "taifex_tx") {
    const res = await taifexGet();
    const data = await res.json().catch(() => null);
    return toolResult(data ?? {ok:false,error:"Invalid TAIFEX response"}, !res.ok || data?.ok === false);
  }
  if (name === "factor_collection_status") {
    try {
      const data = await readPortfolio(env, syncToken);
      return toolResult(factorCollectionStatus(data?.summary, { days: Math.min(30, Math.max(1, Number(args?.days) || 8)) }));
    } catch (error) {
      return toolResult({ ok: false, error: String(error?.message || error).slice(0, 300) }, true);
    }
  }
  if (name === "system_health") {
    // 健康卡片之外，附上最近 3 天的因子收集摘要（讀不到快照就略過，不影響健康卡片）。
    const res = await healthGet({ request: new Request("https://asset-app.local/api/health-cards"), env });
    const data = await res.json().catch(() => null);
    if (data && typeof data === "object") {
      try {
        const snap = await readPortfolio(env, syncToken);
        const st = factorCollectionStatus(snap?.summary, { days: 3 });
        data.factorCollection = st.ok ? { syncedAt: st.syncedAt, lastIntradayDay: st.lastIntradayDay, lastTomorrowDay: st.lastTomorrowDay, intraday: st.intraday, tomorrow: st.tomorrow } : { ok: false, reason: st.reason };
      } catch (error) { data.factorCollection = { ok: false, reason: String(error?.message || error).slice(0, 200) }; }
      // 因子資料來源（量價、前日廣度、融資、法人）此刻從伺服器抓不抓得到；任何一項失敗只記在這裡。
      // AI 問答的 Claude（送的額度期間）：金鑰有沒有讀到、上次成功／失敗、實際問一句測試。
      try { data.claudeAsk = await claudeAskStatus(env, { probe: true }); } catch (error) { data.claudeAsk = { ok: false, error: String(error?.message || error).slice(0, 200) }; }
      // 報價診斷：最近幾次從哪個機房讀證交所、成功或失敗（手機走的機房可能跟檢查工具不同）
      try { data.quoteDiag = JSON.parse((await env.health_kv?.get("quote-diag")) || "null"); } catch { data.quoteDiag = null; }
      try { data.factorSources = await probeFactorSources(env); } catch (error) { data.factorSources = { ok: false, error: String(error?.message || error).slice(0, 200) }; }
    }
    return toolResult(data ?? { ok:false, error:"Invalid endpoint response" }, !res.ok || data?.ok === false);
  }
  if (name === "pending_trades") {
    const req = new Request("https://asset-app.local/api/pending-trades", { headers:{ authorization:`Bearer ${syncToken}` } });
    const res = await pendingTradesGet({request:req, env});
    const data = await res.json().catch(()=>null);
    return toolResult(data ?? {ok:false,error:"Invalid pending-trades response"}, !res.ok || data?.ok === false);
  }
  return null;
}

/**
 * Assets MCP core. worker.js routes /mcp here after OAuth verification and
 * provides the server-side portfolio sync token as context.syncToken.
 */
export async function handlePreparedAssetMcp(request, env, context = {}) {
  if (!validSyncToken(context.syncToken)) {
    return rpcError(null, -32001, "Asset connector is not authorized", 401);
  }
  if (request.method === "GET") {
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }
  if (request.method !== "POST") return rpcError(null, -32600, "Method Not Allowed", 405);

  let body;
  try {
    body = await request.json();
  } catch {
    return rpcError(null, -32700, "Parse error", 400);
  }
  if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return rpcError(body?.id, -32600, "Invalid Request", 400);
  }

  if (body.method === "initialize") {
    return rpc(body.id, {
      protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(body.params?.protocolVersion)
        ? body.params.protocolVersion
        : SUPPORTED_PROTOCOL_VERSIONS[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER,
      instructions:
        "Z∞ Assets 是受控式唯讀資產 Agent。廣泛問題如『今天資產狀況怎樣／幫我看一下資產』優先使用 asset_agent_brief，一次取得今日紀錄/市場時段、必要的即時報價、系統健康與待確認交易，避免重複呼叫。只問『今天資產多少／今天有沒有記錄』時用 today_asset_status；只問即時持股市值時用 portfolio_live_snapshot；大盤／加權指數看 portfolio_live_snapshot 或 asset_agent_brief 的 index 欄位，或用 stock_quote 查 TAIEX（index.available 為 false 時照 index.reason 說明，不可補猜）；個股行情用 stock_quote；新聞用 stock_news；歷史走勢用 daily_history；盤中 5／10／15 分 K 用 intraday_bars（found 為 false 時明說沒有紀錄，不可拿日 K 或即時報價冒充）。大盤盤中全貌（市場狀態、加權／櫃買指數、累計成交量、量比、全日預估量）用 market_snapshot；整條每分鐘累計量與前 5 日同時間對照用 index_turnover；兩者只讀排程寫好的快取。每塊資料都有 status 與 day（資料所屬交易日）：ok 正常；stale 只在盤中，表示沒更新或抓取失敗（數字是上一次的，要說明）；partial 比較基礎未定案（天數不足、缺日或行事曆不明時推論的日期範圍，看 comparisonReason；上櫃沒有前 5 日同時間）或報表不完整；suspect 來源數值不合理未採用；closed 不在盤中（不是過期）；但 closed 仍帶 error 時要照說，error 為 no_data_today 表示今天開市卻只有前一日（day）的資料，不可說成今天的收盤；closeFillError／lastFetchError 是同一塊的其他原因，errorAt／closeFillErrorAt／lastFetchErrorAt 是各自那次抓取的時間；found 為 false 時也要照 error 說明為什麼沒有。盤中沒有成交金額（cumValueMillion 為 null），不可自行估算。盤前（08:30–09:00）index.twse.preOpen／index.tpex.preOpen 是 MIS 試撮值；status 為 partial 表示 MIS 沒給試撮值，不可拿昨收當試撮。market_snapshot 另有 sectors（類股指數，收盤後換證交所官方收盤值；finalized 為 false 表示還不是官方收盤值，status 為 partial 時看 staleCodes 或 finalReason；類股與權值股的 errorCodes 是盤外最後一次抓取失敗、沿用舊值的代碼，要說明）、weights（前 10 大權值股貢獻點數與扣除台積電後的指數漲跌，method 為 estimate，是用前一日市值權重算的估算值，回答時要說是估算、不是證交所公布的數字）、futures（台指期近月、合約月份、是否結算日、基差＝期貨－同一分鐘的加權指數，basis 為 null 時照 basisReason 說明；08:45–09:00 由盤前排程約每 5 分鐘更新）、breadth（上市／上櫃普通股漲跌家數、漲停跌停、未成交；盤中每 5 分鐘一輪分批統計，covered 小於 expected 或 status partial 時要說數字不完整，failedBatches 是沒抓到、沿用上一輪的批次；unavailable 照 reason 說明，不可自行估算；收盤後 finalized 為 true 才是官方家數）。sectors／weights／futures 與 breadth.twse／breadth.tpex 的 errors 是今天各來源（mis 盤中、closeFill 收盤補抓、kv 快取讀取）最後一次失敗與時間，之後成功也照留，現在是否正常看 status；reason 為 no_data_today 表示今天開市卻只有 day 那天的資料。證交所／櫃買／期交所資料只供個人使用，不得轉散布。today_asset_status 的實際每日紀錄優先於任何即時估值；沒有今日紀錄時絕不可拿即時市值冒充。所有工具皆唯讀，不得宣稱已交易、已修改持股或已補登資產。資料缺失、過期或報價不完整時明說。回答用繁體中文，先結論，再注意事項與下一步。",
    });
  }

  if (body.method.startsWith("notifications/")) return new Response(null, { status: 202 });
  if (body.method === "ping") return rpc(body.id, {});
  if (body.method === "tools/list") return rpc(body.id, { tools: PREPARED_ASSET_TOOLS });

  if (body.method === "tools/call") {
    const result = await callTool(
      body.params?.name,
      body.params?.arguments || {},
      env,
      context.syncToken,
    );
    if (!result) return rpcError(body.id, -32602, "Unknown tool");
    return rpc(body.id, result);
  }

  return rpcError(body.id, -32601, "Method not found");
}
